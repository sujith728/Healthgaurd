# HealthGuard AI — Software-only hackathon prototype

A local Flask web application for patient registration, manually entered/simulated vital-sign readings, YOLO pose-based video review, and optional email alerts.

## Important safety limits
- This is an educational hackathon prototype, not a medical device.
- Do not connect it to real ICU workflows or use it for clinical decisions.
- Vital signs are manually entered or simulated. A laptop camera cannot reliably measure BP, heart rate, temperature, or SpO2.
- The AI only flags a possible near-horizontal torso posture using a simple pose heuristic. It does not diagnose a fall, seizure, or emergency.
- Demo thresholds in `app.py` are illustrative and must not be used as clinical thresholds.
- Use only consented demo videos. Protect patient privacy; do not upload identifiable patient footage to public services.

## 1. Install prerequisites
- Python 3.10 or 3.11 recommended
- VS Code
- Internet connection for installing packages and downloading the YOLO pose model on first run

## 2. Open the project
Extract the ZIP, open the `healthguard_ai` folder in VS Code, then open Terminal.

### Windows PowerShell
```powershell
py -3.11 -m venv .venv
.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
copy .env.example .env
python app.py
```

### macOS / Linux
```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
pip install -r requirements.txt
cp .env.example .env
python app.py
```

Open http://127.0.0.1:5000

The first AI run downloads `yolo11n-pose.pt`; allow time and internet access.

## 3. Demo the app
1. Click **Register Patient** and add `PT-1001`, a demo name, ward `ICU`, and a doctor email.
2. Select `PT-1001` under Health readings and enter sample values.
3. Try an intentionally out-of-demo-range value to show the dashboard alert. Explain that these are sample thresholds, not clinical rules.
4. Select the patient under AI camera monitoring.
5. Start webcam and allow browser camera access, or upload a consented sample video.
6. Review the recent alerts list.

## 4. Configure email alerts
For Gmail:
1. Enable 2-Step Verification on the Google account.
2. Create an App Password in Google Account security settings (if eligible).
3. Put SMTP values in `.env`. Do not use your normal Gmail password.
4. Restart Flask.
5. Register a patient with the recipient's email address.
6. Trigger a demo threshold alert or a camera posture flag.

If SMTP is not configured, the event is still stored in the dashboard and the app continues to work.

## 5. Project structure
```text
healthguard_ai/
  app.py
  requirements.txt
  .env.example
  README.md
  templates/
    index.html
  static/
    app.js
    style.css
  uploads/
```

## 6. Troubleshooting
- **`python` not found:** install Python 3.10/3.11 and enable PATH.
- **PowerShell activation blocked:** run `Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass`, then activate again.
- **Camera not opening:** use `http://127.0.0.1:5000` on the same computer, allow camera permission, and close other apps using the webcam.
- **YOLO package/model error:** rerun `pip install -r requirements.txt`; ensure internet access on first AI run.
- **Video codec error:** try an MP4 encoded with H.264.
- **Email not sent:** check `.env`, use a Google App Password, and verify recipient email. Alerts remain in dashboard even if email fails.

## 7. Suggested 8-hour hackathon build order
1. Run Flask and show the dashboard.
2. Register patients and assign unique IDs.
3. Save demo health readings to SQLite.
4. Demonstrate threshold alert creation.
5. Add webcam and video upload AI analysis.
6. Configure email notification.
7. Test with sample data and consented video.
8. Prepare a 2-minute demo and explain limitations honestly.
