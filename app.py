import os
import sqlite3
import smtplib
import base64
import math
import time
from email.message import EmailMessage
from datetime import datetime
from pathlib import Path

import cv2
import numpy as np
from flask import Flask, render_template, request, jsonify, send_from_directory
from dotenv import load_dotenv
from werkzeug.utils import secure_filename

load_dotenv()
BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "healthguard.db"
UPLOAD_DIR = BASE_DIR / "uploads"
UPLOAD_DIR.mkdir(exist_ok=True)
RECORDINGS_DIR = BASE_DIR / "recordings"
RECORDINGS_DIR.mkdir(exist_ok=True)

app = Flask(__name__)
app.secret_key = os.getenv("FLASK_SECRET_KEY", "change-this-for-local-demo")
app.config["MAX_CONTENT_LENGTH"] = 150 * 1024 * 1024

# Demo thresholds only. They are not clinical alarm limits.
DEMO_LIMITS = {
    "heart_rate_low": 50,
    "heart_rate_high": 120,
    "spo2_low": 92,
    "temperature_high_f": 100.4,
    "systolic_high": 160,
    "systolic_low": 90,
    "diastolic_high": 100,
}

_pose_model = None
_pose_tracker = {}
_alert_cooldown = {}


def db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    with db() as con:
        con.execute(
            """CREATE TABLE IF NOT EXISTS patients (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                patient_code TEXT UNIQUE NOT NULL,
                name TEXT NOT NULL,
                age INTEGER,
                ward TEXT,
                bed_number TEXT,
                doctor_name TEXT,
                doctor_email TEXT,
                created_at TEXT NOT NULL
            )"""
        )
        patient_cols = [
            r["name"] for r in con.execute("PRAGMA table_info(patients)").fetchall()
        ]
        if "bed_number" not in patient_cols:
            con.execute("ALTER TABLE patients ADD COLUMN bed_number TEXT")
        if "doctor_name" not in patient_cols:
            con.execute("ALTER TABLE patients ADD COLUMN doctor_name TEXT")
        con.execute(
            """CREATE TABLE IF NOT EXISTS readings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                patient_code TEXT NOT NULL,
                heart_rate REAL,
                systolic REAL,
                diastolic REAL,
                temperature REAL,
                spo2 REAL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL
            )"""
        )
        con.execute(
            """CREATE TABLE IF NOT EXISTS events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                patient_code TEXT NOT NULL,
                event_type TEXT NOT NULL,
                details TEXT,
                acknowledged INTEGER DEFAULT 0,
                created_at TEXT NOT NULL
            )"""
        )
        cols = [r["name"] for r in con.execute("PRAGMA table_info(events)").fetchall()]
        if "acknowledged" not in cols:
            con.execute("ALTER TABLE events ADD COLUMN acknowledged INTEGER DEFAULT 0")
        con.execute(
            """CREATE TABLE IF NOT EXISTS recordings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                patient_code TEXT NOT NULL,
                filename TEXT NOT NULL,
                created_at TEXT NOT NULL
            )"""
        )


def send_email(to_addr, subject, body):
    host = os.getenv("SMTP_HOST")
    user = os.getenv("SMTP_USER")
    password = os.getenv("SMTP_PASSWORD")
    port = int(os.getenv("SMTP_PORT", "587"))
    sender = os.getenv("SMTP_FROM", user or "")
    if not all([host, user, password, sender, to_addr]) or "your-email" in str(user):
        return False, "Email not configured; alert saved in dashboard."
    try:
        msg = EmailMessage()
        msg["Subject"] = subject
        msg["From"] = sender
        msg["To"] = to_addr
        msg.set_content(body)
        with smtplib.SMTP(host, port, timeout=15) as server:
            server.starttls()
            server.login(user, password)
            server.send_message(msg)
        return True, "Email sent."
    except Exception as exc:
        return False, f"Email failed: {exc}"


def can_trigger_cooldown(key, seconds=30):
    now = time.time()
    last = _alert_cooldown.get(key, 0)
    if now - last >= seconds:
        _alert_cooldown[key] = now
        return True
    return False


def save_event(patient_code, event_type, details, email_alert=False, alert_label=None):
    now = datetime.now().isoformat(timespec="seconds")
    with db() as con:
        con.execute(
            "INSERT INTO events(patient_code,event_type,details,acknowledged,created_at) VALUES(?,?,?,0,?)",
            (patient_code, event_type, details, now),
        )
    email_status = "No doctor email saved."
    if email_alert:
        with db() as con:
            patient = con.execute(
                """SELECT bed_number, doctor_email, doctor_name
                FROM patients WHERE patient_code=?""",
                (patient_code,),
            ).fetchone()
        if patient and patient["doctor_email"]:
            alert_text = alert_label or event_type
            bed_no = patient["bed_number"] if patient["bed_number"] else "N/A"
            timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            _, email_status = send_email(
                patient["doctor_email"],
                f"AI Patient Alert: {patient_code} - {alert_text}",
                (
                    "Dear Doctor,\n\n"
                    "An alert has been detected by the AI Patient Monitoring System.\n\n"
                    f"Patient ID: {patient_code}\n\n"
                    f"Bed No: {bed_no}\n\n"
                    f"Alert: {alert_text}\n\n"
                    f"Time: {timestamp}\n\n"
                    "Kindly check the patient's condition immediately.\n\n"
                    "Regards,\n"
                    "AI Patient Monitoring System"
                ),
            )
    return email_status


def evaluate_reading(r):
    alerts = []
    if r["heart_rate"] is not None and (
        r["heart_rate"] < DEMO_LIMITS["heart_rate_low"]
        or r["heart_rate"] > DEMO_LIMITS["heart_rate_high"]
    ):
        alerts.append(f"Heart rate ({r['heart_rate']:.0f} BPM) outside demo range")
    if r["spo2"] is not None and r["spo2"] < DEMO_LIMITS["spo2_low"]:
        alerts.append(f"SpO2 ({r['spo2']:.0f}%) below demo threshold")
    if r["temperature"] is not None and r["temperature"] > DEMO_LIMITS["temperature_high_f"]:
        alerts.append(f"Temperature ({r['temperature']:.1f}°F) above demo threshold")
    if r["systolic"] is not None and (
        r["systolic"] < DEMO_LIMITS["systolic_low"]
        or r["systolic"] > DEMO_LIMITS["systolic_high"]
    ):
        alerts.append(f"Systolic BP ({r['systolic']:.0f}) outside demo range")
    if r["diastolic"] is not None and r["diastolic"] > DEMO_LIMITS["diastolic_high"]:
        alerts.append(f"Diastolic BP ({r['diastolic']:.0f}) above demo threshold")
    return alerts


def get_pose_model():
    global _pose_model
    if _pose_model is None:
        from ultralytics import YOLO
        _pose_model = YOLO("yolo11n-pose.pt")
    return _pose_model


def encode_frame_b64(frame):
    h, w = frame.shape[:2]
    if w > 640:
        scale = 640.0 / w
        frame = cv2.resize(frame, (640, int(h * scale)))
    ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
    if not ok:
        return None
    return "data:image/jpeg;base64," + base64.b64encode(buf.tobytes()).decode("ascii")


def analyze_image(
    image, patient_code=None, track_inactivity=False, tracker_store=None
):
    """Return pose flags and motion metrics for an image."""
    model = get_pose_model()
    result = model.predict(image, imgsz=640, conf=0.35, verbose=False)[0]
    people = len(result.boxes) if result.boxes is not None else 0
    possible_horizontal = False
    prolonged_inactivity = False
    abnormal_movement = False
    motion_score = 0.0
    still_count = 0
    store = _pose_tracker if tracker_store is None else tracker_store

    h, w = image.shape[:2]
    xy = None
    confs = None
    if result.keypoints is not None and result.keypoints.xy is not None:
        xy = result.keypoints.xy.cpu().numpy()
        confs = (
            result.keypoints.conf.cpu().numpy()
            if result.keypoints.conf is not None
            else np.ones(xy.shape[:2], dtype=float)
        )
        for idx, pts in enumerate(xy):
            if len(pts) <= 12 or confs is None:
                continue
            needed = [5, 6, 11, 12]
            if any(confs[idx][keypoint] < 0.25 for keypoint in needed):
                continue
            shoulder = (pts[5] + pts[6]) / 2
            hip = (pts[11] + pts[12]) / 2
            dx = float(hip[0] - shoulder[0])
            dy = float(hip[1] - shoulder[1])
            angle = abs(math.degrees(math.atan2(dy, dx)))
            angle = min(angle, 180 - angle)
            if angle < 35:
                possible_horizontal = True

    primary_box = None
    if people > 0 and result.boxes.xywhn is not None:
        boxes_xywhn = result.boxes.xywhn.cpu().numpy()
        if len(boxes_xywhn):
            primary_box = boxes_xywhn[0]
            bw, bh = float(primary_box[2]), float(primary_box[3])
            if bh > 0 and bw / bh > 1.35:
                possible_horizontal = True

    if track_inactivity and patient_code:
        current_keypoints = {}
        current_confidences = {}
        if xy is not None and len(xy) and w > 0 and h > 0:
            primary_points = xy[0]
            primary_confs = confs[0]
            for keypoint_index in range(min(13, len(primary_points), len(primary_confs))):
                confidence = float(primary_confs[keypoint_index])
                if confidence >= 0.25:
                    current_keypoints[keypoint_index] = (
                        float(primary_points[keypoint_index][0]) / w,
                        float(primary_points[keypoint_index][1]) / h,
                    )
                    current_confidences[keypoint_index] = confidence

        box_anchor = None
        if primary_box is not None:
            box_anchor = (float(primary_box[0]), float(primary_box[1]))
        anchor = (
            (
                sum(point[0] for point in current_keypoints.values()) / len(current_keypoints),
                sum(point[1] for point in current_keypoints.values()) / len(current_keypoints),
            )
            if current_keypoints
            else box_anchor
        )

        if anchor is not None:
            prev = store.get(patient_code)
            mean_shift = 0.0
            max_shift = 0.0
            anchor_shift = 0.0
            if prev is not None:
                previous_keypoints = prev.get("keypoints", {})
                previous_confidences = prev.get("confidences", {})
                shifts = []
                for keypoint_index, point in current_keypoints.items():
                    previous_point = previous_keypoints.get(keypoint_index)
                    previous_confidence = previous_confidences.get(keypoint_index, 0.0)
                    if previous_point is not None and previous_confidence >= 0.25:
                        shifts.append(math.hypot(
                            point[0] - previous_point[0],
                            point[1] - previous_point[1],
                        ))
                if shifts:
                    mean_shift = sum(shifts) / len(shifts)
                    max_shift = max(shifts)
                previous_anchor = prev.get("anchor")
                if previous_anchor is not None:
                    anchor_shift = math.hypot(
                        anchor[0] - previous_anchor[0],
                        anchor[1] - previous_anchor[1],
                    )

                abnormal_movement = (
                    mean_shift >= 0.04
                    or max_shift >= 0.09
                    or anchor_shift >= 0.06
                )
                if (
                    not abnormal_movement
                    and anchor_shift < 0.015
                    and max_shift < 0.025
                ):
                    still_count = prev.get("still_count", 0) + 1
                else:
                    still_count = 0

            motion_score = round(max(mean_shift, anchor_shift), 3)
            store[patient_code] = {
                "anchor": anchor,
                "keypoints": current_keypoints,
                "confidences": current_confidences,
                "still_count": still_count,
            }
            if still_count >= 10:
                prolonged_inactivity = True
        elif people == 0:
            store.pop(patient_code, None)

    annotated = result.plot()
    preview_b64 = encode_frame_b64(annotated)
    return (
        people,
        possible_horizontal,
        prolonged_inactivity,
        abnormal_movement,
        motion_score,
        still_count,
        preview_b64,
    )


def dashboard_snapshot():
    with db() as con:
        patients = [
            dict(r)
            for r in con.execute("SELECT * FROM patients ORDER BY id DESC").fetchall()
        ]
        latest_readings = [
            dict(r)
            for r in con.execute(
                """SELECT r.* FROM readings r
                INNER JOIN (SELECT patient_code, MAX(id) AS max_id FROM readings GROUP BY patient_code) x
                ON r.id=x.max_id ORDER BY r.id DESC"""
            ).fetchall()
        ]
        events = [
            dict(r)
            for r in con.execute(
                "SELECT * FROM events ORDER BY id DESC LIMIT 20"
            ).fetchall()
        ]
        total_alerts = con.execute("SELECT COUNT(*) FROM events").fetchone()[0]
        unack_alerts = con.execute(
            "SELECT COUNT(*) FROM events WHERE COALESCE(acknowledged, 0)=0"
        ).fetchone()[0]

    reading_map = {r["patient_code"]: r for r in latest_readings}
    alert_patients = sum(1 for r in latest_readings if r["status"] == "ALERT")
    normal_patients = sum(1 for r in latest_readings if r["status"] != "ALERT")

    return {
        "patients": patients,
        "latest_readings": reading_map,
        "events": events,
        "stats": {
            "total_patients": len(patients),
            "normal_patients": normal_patients,
            "alert_patients": alert_patients,
            "total_alerts": total_alerts,
            "unack_alerts": unack_alerts,
        },
    }


@app.route("/")
def index():
    with db() as con:
        patients = con.execute("SELECT * FROM patients ORDER BY id DESC").fetchall()
        readings = con.execute(
            """SELECT r.* FROM readings r
            INNER JOIN (SELECT patient_code, MAX(id) AS max_id FROM readings GROUP BY patient_code) x
            ON r.id=x.max_id ORDER BY r.id DESC"""
        ).fetchall()
        events = con.execute("SELECT * FROM events ORDER BY id DESC LIMIT 12").fetchall()
        patient_count = con.execute("SELECT COUNT(*) FROM patients").fetchone()[0]
        alert_count = con.execute("SELECT COUNT(*) FROM events").fetchone()[0]
    return render_template(
        "index.html",
        patients=patients,
        readings=readings,
        events=events,
        patient_count=patient_count,
        alert_count=alert_count,
    )


@app.get("/api/dashboard")
def api_dashboard():
    return jsonify(ok=True, **dashboard_snapshot())


@app.delete("/api/patients/<code>")
def delete_patient(code):
    code = code.strip().upper()
    with db() as con:
        con.execute("DELETE FROM readings WHERE patient_code=?", (code,))
        con.execute("DELETE FROM events WHERE patient_code=?", (code,))
        cur = con.execute("DELETE FROM patients WHERE patient_code=?", (code,))
    if cur.rowcount == 0:
        return jsonify(ok=False, error="Patient not found."), 404
    _pose_tracker.pop(code, None)
    return jsonify(ok=True, message=f"Patient {code} deleted.")


@app.post("/api/patients")
def add_patient():
    data = request.get_json(silent=True) or request.form
    code = (data.get("patient_code") or "").strip().upper()
    name = (data.get("name") or "").strip()
    bed_number = (data.get("bed_number") or "").strip() or None
    doctor_name = (data.get("doctor_name") or "").strip() or None
    if not code or not name:
        return jsonify(ok=False, error="Patient ID and name are required."), 400
    try:
        with db() as con:
            con.execute(
                """INSERT INTO patients(
                    patient_code,name,age,ward,bed_number,doctor_name,doctor_email,created_at
                ) VALUES(?,?,?,?,?,?,?,?)""",
                (
                    code,
                    name,
                    data.get("age") or None,
                    data.get("ward") or "ICU Ward",
                    bed_number,
                    doctor_name,
                    data.get("doctor_email") or None,
                    datetime.now().isoformat(timespec="seconds"),
                ),
            )
        return jsonify(ok=True, message=f"Patient {code} registered.", patient_code=code)
    except sqlite3.IntegrityError:
        return jsonify(ok=False, error="That Patient ID already exists."), 409


@app.post("/api/readings")
def add_reading():
    data = request.get_json(silent=True) or {}
    code = (data.get("patient_code") or "").strip().upper()
    with db() as con:
        exists = con.execute(
            "SELECT 1 FROM patients WHERE patient_code=?", (code,)
        ).fetchone()
    if not exists:
        return jsonify(ok=False, error="Register or select a valid Patient ID first."), 404
    fields = ["heart_rate", "systolic", "diastolic", "temperature", "spo2"]
    try:
        values = {
            k: (float(data[k]) if data.get(k) not in [None, ""] else None)
            for k in fields
        }
    except (TypeError, ValueError):
        return jsonify(ok=False, error="Enter numeric values for health readings."), 400

    alerts = evaluate_reading(values)
    status = "ALERT" if alerts else "DEMO NORMAL"
    now = datetime.now().isoformat(timespec="seconds")
    with db() as con:
        con.execute(
            """INSERT INTO readings(patient_code,heart_rate,systolic,diastolic,temperature,spo2,status,created_at)
            VALUES(?,?,?,?,?,?,?,?)""",
            (
                code,
                values["heart_rate"],
                values["systolic"],
                values["diastolic"],
                values["temperature"],
                values["spo2"],
                status,
                now,
            ),
        )
    email_msg = ""
    if alerts:
        detail = "; ".join(alerts)
        email_msg = save_event(
            code, "Vital-sign demo threshold alert", detail, email_alert=True
        )
    return jsonify(
        ok=True,
        status=status,
        alerts=alerts,
        email_status=email_msg,
        message="Reading saved. "
        + (", ".join(alerts) if alerts else "All vitals within demo limits."),
    )


@app.post("/api/analyze-frame")
def analyze_frame():
    code = (request.form.get("patient_code") or "").strip().upper()
    file = request.files.get("frame")
    if not file:
        return jsonify(ok=False, error="No camera frame received."), 400
    with db() as con:
        exists = con.execute(
            "SELECT 1 FROM patients WHERE patient_code=?", (code,)
        ).fetchone()
    if not exists:
        return jsonify(ok=False, error="Select a valid patient first."), 404
    raw = np.frombuffer(file.read(), np.uint8)
    frame = cv2.imdecode(raw, cv2.IMREAD_COLOR)
    if frame is None:
        return jsonify(ok=False, error="Could not read image frame."), 400
    try:
        (
            people,
            horizontal,
            inactivity,
            abnormal_movement,
            motion_score,
            still_count,
            preview_b64,
        ) = analyze_image(
            frame, patient_code=code, track_inactivity=True
        )
    except Exception as exc:
        return jsonify(ok=False, error=f"AI model error: {exc}"), 500

    alert_triggered = False
    detected_alert = None
    email_status = ""
    alerts = (
        (horizontal, "Fall / Horizontal Posture", "Fall", f"{code}:fall"),
        (inactivity, "No Movement", "No Movement", f"{code}:inactive"),
        (abnormal_movement, "Abnormal Movement", "Abnormal Movement", f"{code}:movement"),
    )
    for detected, event_type, alert_label, cooldown_key in alerts:
        if not detected or not can_trigger_cooldown(cooldown_key, seconds=10):
            continue
        email_status = save_event(
            code,
            event_type,
            f"AI webcam monitoring detected: {alert_label}. Nurse verification required.",
            email_alert=True,
            alert_label=alert_label,
        )
        alert_triggered = True
        detected_alert = alert_label

    msgs = []
    if horizontal:
        msgs.append("Fall / Horizontal Posture")
    if inactivity:
        msgs.append("No Movement")
    if abnormal_movement:
        msgs.append("Abnormal Movement")
    if not msgs:
        message = (
            f"Normal monitoring (People: {people} | Motion: {motion_score} "
            f"| Still: {still_count}/10)"
        )
    else:
        message = (
            f"{' | '.join(msgs)} (People: {people} | Motion: {motion_score} "
            f"| Still: {still_count}/10)"
        )

    return jsonify(
        ok=True,
        people=people,
        motion_score=motion_score,
        still_count=still_count,
        possible_horizontal_posture=horizontal,
        prolonged_inactivity=inactivity,
        abnormal_movement=abnormal_movement,
        alert_triggered=alert_triggered,
        detected_alert=detected_alert,
        email_status=email_status,
        annotated_image=preview_b64,
        message=message,
    )


@app.post("/api/reset-tracker/<code>")
def reset_tracker(code):
    code = code.strip().upper()
    _pose_tracker.pop(code, None)
    for key in list(_alert_cooldown):
        if key.startswith(f"{code}:"):
            _alert_cooldown.pop(key, None)
    return jsonify(ok=True, message=f"Tracker reset for {code}.")


def run_video_analysis(video_path, patient_code):
    cap = cv2.VideoCapture(str(video_path))
    frame_no, checked, flagged = 0, 0, 0
    preview_image = None
    local_tracker = {}
    detected_alerts = {}
    try:
        while cap.isOpened():
            ok, frame = cap.read()
            if not ok:
                break
            frame_no += 1
            if frame_no % 5 != 0:
                continue
            checked += 1
            (
                people,
                horizontal,
                inactivity,
                abnormal_movement,
                motion_score,
                still_count,
                b64,
            ) = analyze_image(
                frame,
                patient_code=patient_code,
                track_inactivity=True,
                tracker_store=local_tracker,
            )
            detected = []
            if horizontal:
                detected.append(("Fall / Horizontal Posture", "Fall"))
            if inactivity:
                detected.append(("No Movement", "No Movement"))
            if abnormal_movement:
                detected.append(("Abnormal Movement", "Abnormal Movement"))
            if preview_image is None or detected:
                preview_image = b64
            if detected:
                flagged += 1
                for event_type, alert_label in detected:
                    detected_alerts[event_type] = alert_label
    finally:
        cap.release()

    for event_type, alert_label in detected_alerts.items():
        save_event(
            patient_code,
            event_type,
            f"Saved video analysis detected {alert_label} in sampled frames. Nurse must review video.",
            email_alert=True,
            alert_label=alert_label,
        )
    return checked, flagged, preview_image


@app.post("/api/analyze-video")
def analyze_video():
    code = (request.form.get("patient_code") or "").strip().upper()
    video = request.files.get("video")
    with db() as con:
        exists = con.execute(
            "SELECT 1 FROM patients WHERE patient_code=?", (code,)
        ).fetchone()
    if not exists:
        return jsonify(ok=False, error="Select a valid patient first."), 404
    if not video or not video.filename:
        return jsonify(ok=False, error="Choose a video file."), 400
    suffix = Path(video.filename).suffix.lower()
    if suffix not in [".mp4", ".avi", ".mov", ".mkv", ".webm"]:
        return jsonify(ok=False, error="Supported formats: MP4, AVI, MOV, MKV, WEBM."), 400

    temp_path = UPLOAD_DIR / f"upload_{datetime.now().strftime('%Y%m%d%H%M%S%f')}{suffix}"
    video.save(temp_path)
    try:
        checked, flagged, preview_image = run_video_analysis(temp_path, code)
    except Exception as exc:
        return jsonify(ok=False, error=f"Video analysis failed: {exc}"), 500
    finally:
        temp_path.unlink(missing_ok=True)

    return jsonify(
        ok=True,
        frames_checked=checked,
        flagged_frames=flagged,
        preview_image=preview_image,
        message=f"Video analyzed ({checked} sampled frames). {flagged} frame(s) flagged.",
    )


@app.post("/api/recordings")
def save_recording():
    code = (request.form.get("patient_code") or "").strip().upper()
    video = request.files.get("video")
    if not video or not video.filename:
        return jsonify(ok=False, error="Choose a webcam recording."), 400

    with db() as con:
        patient = con.execute(
            "SELECT 1 FROM patients WHERE patient_code=?", (code,)
        ).fetchone()
    if not patient:
        return jsonify(ok=False, error="Select a valid patient first."), 404

    suffix = Path(video.filename).suffix.lower() or ".webm"
    if suffix not in [".mp4", ".avi", ".mov", ".mkv", ".webm"]:
        return jsonify(ok=False, error="Unsupported recording format."), 400
    safe_code = secure_filename(code)
    timestamp = datetime.now().strftime("%Y%m%d%H%M%S%f")
    filename = f"{safe_code}_{timestamp}{suffix}"
    file_path = RECORDINGS_DIR / filename
    video.save(file_path)
    if file_path.stat().st_size == 0:
        file_path.unlink(missing_ok=True)
        return jsonify(ok=False, error="The recording file is empty."), 400

    created_at = datetime.now().isoformat(timespec="seconds")
    with db() as con:
        cur = con.execute(
            "INSERT INTO recordings(patient_code,filename,created_at) VALUES(?,?,?)",
            (code, filename, created_at),
        )
        recording = {
            "id": cur.lastrowid,
            "patient_code": code,
            "filename": filename,
            "created_at": created_at,
        }
    return jsonify(ok=True, recording=recording, message="Webcam video saved.")


@app.get("/api/recordings")
def list_recordings():
    patient_code = (request.args.get("patient_code") or "").strip().upper()
    with db() as con:
        if patient_code:
            rows = con.execute(
                "SELECT * FROM recordings WHERE patient_code=? ORDER BY id DESC LIMIT 20",
                (patient_code,),
            ).fetchall()
        else:
            rows = con.execute(
                "SELECT * FROM recordings ORDER BY id DESC LIMIT 20"
            ).fetchall()
    return jsonify(ok=True, recordings=[dict(row) for row in rows])


@app.get("/recordings/<path:filename>")
def serve_recording(filename):
    return send_from_directory(RECORDINGS_DIR, filename)


@app.post("/api/recordings/<int:rec_id>/analyze")
def analyze_saved_recording(rec_id):
    with db() as con:
        recording = con.execute(
            "SELECT * FROM recordings WHERE id=?", (rec_id,)
        ).fetchone()
    if not recording:
        return jsonify(ok=False, error="Recording not found."), 404
    filename = Path(recording["filename"]).name
    file_path = RECORDINGS_DIR / filename
    if not file_path.is_file():
        return jsonify(ok=False, error="Recording file not found."), 404
    try:
        checked, flagged, preview_image = run_video_analysis(
            file_path, recording["patient_code"]
        )
    except Exception as exc:
        return jsonify(ok=False, error=f"Video analysis failed: {exc}"), 500
    return jsonify(
        ok=True,
        frames_checked=checked,
        flagged_frames=flagged,
        preview_image=preview_image,
        message=f"Video analyzed ({checked} sampled frames). {flagged} frame(s) flagged.",
    )


@app.delete("/api/recordings/<int:rec_id>")
def delete_recording(rec_id):
    with db() as con:
        recording = con.execute(
            "SELECT filename FROM recordings WHERE id=?", (rec_id,)
        ).fetchone()
        if not recording:
            return jsonify(ok=False, error="Recording not found."), 404
        file_path = RECORDINGS_DIR / Path(recording["filename"]).name
        file_path.unlink(missing_ok=True)
        con.execute("DELETE FROM recordings WHERE id=?", (rec_id,))
    return jsonify(ok=True, message="Recording deleted.")


@app.get("/api/patient/<code>")
def patient_detail(code):
    code = code.upper()
    with db() as con:
        patient = con.execute(
            "SELECT * FROM patients WHERE patient_code=?", (code,)
        ).fetchone()
        readings = con.execute(
            "SELECT * FROM readings WHERE patient_code=? ORDER BY id DESC LIMIT 20",
            (code,),
        ).fetchall()
        events = con.execute(
            "SELECT * FROM events WHERE patient_code=? ORDER BY id DESC LIMIT 15",
            (code,),
        ).fetchall()
    if not patient:
        return jsonify(ok=False, error="Patient not found."), 404
    return jsonify(
        ok=True,
        patient=dict(patient),
        readings=[dict(x) for x in readings],
        events=[dict(x) for x in events],
    )


@app.post("/api/events/<int:event_id>/ack")
def ack_event(event_id):
    with db() as con:
        con.execute("UPDATE events SET acknowledged=1 WHERE id=?", (event_id,))
    return jsonify(ok=True, message="Alert marked as verified by nurse.")


@app.delete("/api/events/<int:event_id>")
def delete_event(event_id):
    with db() as con:
        cur = con.execute("DELETE FROM events WHERE id=?", (event_id,))
        if cur.rowcount == 0:
            return jsonify(ok=False, message="Alert not found."), 404
    return jsonify(ok=True, message="Alert deleted.")


@app.delete("/api/events")
def clear_events():
    scope = request.args.get("scope", "all")
    with db() as con:
        if scope == "verified":
            cur = con.execute(
                "DELETE FROM events WHERE COALESCE(acknowledged, 0) = 1"
            )
        else:
            cur = con.execute("DELETE FROM events")
        deleted = cur.rowcount
    return jsonify(
        ok=True,
        deleted=deleted,
        message=f"Cleared {deleted} alert(s).",
    )


@app.get("/health")
def health():
    return jsonify(ok=True, app="HealthGuard AI")


init_db()

if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000, debug=True)