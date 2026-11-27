let selectedPatient = null;
let watchTimer = null;
let webcamStream = null;
let mediaRecorder = null;
let recordedChunks = [];
let recordingPatientCode = null;
let webcamStopPromise = null;
let camTimer = null;
let isAnalyzingFrame = false;
let soundEnabled = true;
let vitalsChart = null;
let lastKnownAlertCount = null;
let initialPatientSelectionDone = false;

const el = (id) => document.getElementById(id);
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}[char]));

function showToast(msg) {
  const t = el("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add("hidden"), 3500);
}

function playBeep() {
  if (!soundEnabled) return;
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    gain.gain.setValueAtTime(0.12, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.35);
  } catch (_) {}
}

async function fetchDashboard() {
  const res = await fetch("/api/dashboard");
  const data = await res.json();
  if (!data.ok) return;

  el("kpiTotal").textContent = data.stats.total_patients;
  el("kpiNormal").textContent = data.stats.normal_patients;
  el("kpiAlertPatients").textContent = data.stats.alert_patients;
  el("kpiUnack").textContent = data.stats.unack_alerts;

  if (lastKnownAlertCount !== null && data.stats.total_alerts > lastKnownAlertCount) {
    playBeep();
  }
  lastKnownAlertCount = data.stats.total_alerts;

  renderRoster(data.patients, data.latest_readings);
  renderAlerts(data.events);

  if (!initialPatientSelectionDone) {
    initialPatientSelectionDone = true;
    if (!selectedPatient && data.patients.length > 0) {
      selectPatient(data.patients[0].patient_code);
    }
  } else if (selectedPatient) {
    loadSelectedPatientDetails();
  }
}

function renderRoster(patients, latestMap) {
  const wrap = el("patientRoster");
  if (!patients.length) {
    wrap.innerHTML = `<p class="empty-msg">No patients registered yet. Click <strong>+ Register Patient</strong> to add a patient.</p>`;
    return;
  }
  wrap.innerHTML = patients
    .map((p) => {
      const r = latestMap[p.patient_code];
      const isAlert = r && r.status === "ALERT";
      const isActive = p.patient_code === selectedPatient;
      const badge = r
        ? `<span class="badge ${isAlert ? "badge-alert" : "badge-ok"}">${isAlert ? "ALERT" : "NORMAL"}</span>`
        : `<span class="badge badge-idle">NEW</span>`;
      const summary = r
        ? `HR ${Math.round(r.heart_rate || 0)} | SpO2 ${Math.round(r.spo2 || 0)}%`
        : "No readings yet";

      return `
        <div class="patient-tile ${isActive ? "active" : ""} ${isAlert ? "is-alert" : ""}" onclick="selectPatient('${p.patient_code}')">
          <div class="tile-top">
            <span class="tile-code">${p.patient_code}</span>
            <div class="tile-actions">
              ${badge}
              <button class="tile-delete" title="Delete patient" onclick="event.stopPropagation(); deletePatient('${p.patient_code}')">✕</button>
            </div>
          </div>
          <div class="tile-meta">
            <div><strong>${p.name}</strong></div>
            <div>${p.ward || "ICU Ward"}${p.bed_number ? ` • ${p.bed_number}` : ""}</div>
            ${p.doctor_name ? `<div>👨‍⚕️ ${p.doctor_name}</div>` : ""}
            <div>${summary}</div>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderAlerts(events) {
  const feed = el("alertFeed");
  if (!events.length) {
    feed.innerHTML = `<p class="empty-msg">No alerts recorded yet.</p>`;
    return;
  }
  feed.innerHTML = events
    .map((ev) => {
      const ack = Number(ev.acknowledged) === 1;
      return `
        <div class="alert-item ${ack ? "ack" : ""}">
          <div>
            <h4>${ev.patient_code} — ${ev.event_type}</h4>
            <p>${ev.details || ""}</p>
            <p>${ev.created_at}</p>
          </div>
          <div class="alert-actions">
            ${
              ack
                ? `<span class="badge badge-ok">Verified</span>`
                : `<button class="btn btn-ok btn-sm" onclick="ackAlert(${ev.id})">Verify</button>`
            }
            <button class="btn btn-secondary btn-sm" title="Delete alert" onclick="deleteAlert(${ev.id})">✕</button>
          </div>
        </div>
      `;
    })
    .join("");
}

window.selectPatient = function (code) {
  selectedPatient = code;
  el("watchToggleBtn").disabled = false;
  el("crashSimBtn").disabled = false;
  loadSelectedPatientDetails();
  fetchDashboardOnlyRosterHighlight();
};

window.deletePatient = async function (code) {
  if (!confirm(`Delete patient ${code} and all their readings/alerts?`)) return;
  if (selectedPatient === code && webcamStream) await stopWebcam();
  const res = await fetch(`/api/patients/${encodeURIComponent(code)}`, { method: "DELETE" });
  const data = await res.json();
  showToast(data.message || data.error || "Failed to delete patient.");
  if (!data.ok) return;

  if (selectedPatient === code) {
    selectedPatient = null;
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
    el("watchToggleBtn").textContent = "▶ Start Virtual Watch";
    el("watchToggleBtn").disabled = true;
    el("crashSimBtn").disabled = true;
    el("selectedPatientLabel").textContent = "Select a patient above";
    el("dispHr").textContent = "--";
    el("dispBp").textContent = "--/--";
    el("dispTemp").textContent = "--";
    el("dispSpo2").textContent = "--";
    if (vitalsChart) {
      vitalsChart.data.labels = [];
      vitalsChart.data.datasets.forEach((dataset) => { dataset.data = []; });
      vitalsChart.update();
    }
    if (webcamStream) await stopWebcam();
  }
  fetchDashboard();
};

function fetchDashboardOnlyRosterHighlight() {
  document.querySelectorAll(".patient-tile").forEach((tile) => {
    const code = tile.querySelector(".tile-code")?.textContent;
    tile.classList.toggle("active", code === selectedPatient);
  });
}

async function loadSelectedPatientDetails() {
  if (!selectedPatient) return;
  const res = await fetch(`/api/patient/${encodeURIComponent(selectedPatient)}`);
  const data = await res.json();
  if (!data.ok) return;

  const p = data.patient;
  el("selectedPatientLabel").textContent = `${p.patient_code} • ${p.name} • ${p.ward || "ICU"}${p.bed_number ? ` • ${p.bed_number}` : ""}${p.doctor_name ? ` • ${p.doctor_name}` : ""}`;

  const latest = data.readings[0];
  if (latest) {
    el("dispHr").textContent = latest.heart_rate != null ? Math.round(latest.heart_rate) : "--";
    el("dispBp").textContent =
      latest.systolic != null && latest.diastolic != null
        ? `${Math.round(latest.systolic)}/${Math.round(latest.diastolic)}`
        : "--/--";
    el("dispTemp").textContent = latest.temperature != null ? latest.temperature.toFixed(1) : "--";
    el("dispSpo2").textContent = latest.spo2 != null ? Math.round(latest.spo2) : "--";
  } else {
    el("dispHr").textContent = "--";
    el("dispBp").textContent = "--/--";
    el("dispTemp").textContent = "--";
    el("dispSpo2").textContent = "--";
  }

  updateChart(data.readings.slice().reverse());
}

function updateChart(readings) {
  if (typeof Chart === "undefined") return;
  const labels = readings.map((r) => (r.created_at || "").slice(11, 19));
  const hrData = readings.map((r) => r.heart_rate);
  const spo2Data = readings.map((r) => r.spo2);

  if (!vitalsChart) {
    const ctx = el("vitalsChart").getContext("2d");
    vitalsChart = new Chart(ctx, {
      type: "line",
      data: {
        labels,
        datasets: [
          { label: "Heart Rate (BPM)", data: hrData, borderColor: "#3b82f6", tension: 0.3 },
          { label: "SpO2 (%)", data: spo2Data, borderColor: "#10b981", tension: 0.3 },
        ],
      },
      options: {
        animation: false,
        plugins: { legend: { labels: { color: "#cbd5e1" } } },
        scales: {
          x: { ticks: { color: "#93a6c8" }, grid: { color: "#1e293b" } },
          y: { ticks: { color: "#93a6c8" }, grid: { color: "#1e293b" }, suggestedMin: 60, suggestedMax: 140 },
        },
      },
    });
  } else {
    vitalsChart.data.labels = labels;
    vitalsChart.data.datasets[0].data = hrData;
    vitalsChart.data.datasets[1].data = spo2Data;
    vitalsChart.update();
  }
}

window.ackAlert = async function (id) {
  await fetch(`/api/events/${id}/ack`, { method: "POST" });
  showToast("Alert verified by nurse.");
  fetchDashboard();
};

window.deleteAlert = async function (id) {
  const res = await fetch(`/api/events/${id}`, { method: "DELETE" });
  const data = await res.json();
  showToast(data.message || data.error || "Failed to delete alert.");
  if (!data.ok) return;
  lastKnownAlertCount = null;
  fetchDashboard();
};

el("clearVerifiedBtn").addEventListener("click", async () => {
  const res = await fetch("/api/events?scope=verified", { method: "DELETE" });
  const data = await res.json();
  showToast(data.message || data.error || "Failed to clear alerts.");
  if (!data.ok) return;
  lastKnownAlertCount = null;
  fetchDashboard();
});

el("clearAllAlertsBtn").addEventListener("click", async () => {
  if (!confirm("Delete all alerts from the Emergency Alert Feed?")) return;
  const res = await fetch("/api/events?scope=all", { method: "DELETE" });
  const data = await res.json();
  showToast(data.message || data.error || "Failed to clear alerts.");
  if (!data.ok) return;
  lastKnownAlertCount = null;
  fetchDashboard();
});

async function submitReading(payload) {
  const res = await fetch("/api/readings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!data.ok) {
    showToast(data.error || "Failed to save reading.");
    return;
  }
  if (data.status === "ALERT") {
    showToast("🚨 ALERT: " + data.alerts.join(", "));
    playBeep();
  }
  fetchDashboard();
}

function randRange(min, max, decimals = 0) {
  const v = Math.random() * (max - min) + min;
  return Number(v.toFixed(decimals));
}

function toggleVirtualWatch() {
  if (!selectedPatient) return;
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
    el("watchToggleBtn").textContent = "▶ Start Virtual Watch";
    showToast("Virtual smartwatch stopped.");
    return;
  }
  const sendSim = () => {
    if (!selectedPatient) return;
    submitReading({
      patient_code: selectedPatient,
      heart_rate: randRange(70, 96),
      systolic: randRange(112, 130),
      diastolic: randRange(72, 84),
      temperature: randRange(97.8, 99.1, 1),
      spo2: randRange(95, 99),
    });
  };
  sendSim();
  watchTimer = setInterval(sendSim, 3000);
  el("watchToggleBtn").textContent = "⏸ Stop Virtual Watch";
  showToast(`Virtual watch streaming for ${selectedPatient}`);
}

function simulateEmergency() {
  if (!selectedPatient) return;
  submitReading({
    patient_code: selectedPatient,
    heart_rate: randRange(136, 152),
    systolic: randRange(168, 185),
    diastolic: randRange(102, 114),
    temperature: randRange(101.0, 102.6, 1),
    spo2: randRange(83, 88),
  });
}

async function startWebcam() {
  if (!selectedPatient) {
    showToast("Please select a patient first.");
    return;
  }
  try {
    const resetResponse = await fetch(`/api/reset-tracker/${encodeURIComponent(selectedPatient)}`, { method: "POST" });
    const resetData = await resetResponse.json();
    if (!resetData.ok) throw new Error(resetData.error || "Could not reset AI tracker.");
    webcamStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    el("webcamVideo").srcObject = webcamStream;
    recordingPatientCode = selectedPatient;
    recordedChunks = [];
    const preferredMimeType = "video/webm;codecs=vp8";
    mediaRecorder = MediaRecorder.isTypeSupported(preferredMimeType)
      ? new MediaRecorder(webcamStream, { mimeType: preferredMimeType })
      : new MediaRecorder(webcamStream);
    mediaRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) recordedChunks.push(event.data);
    };
    mediaRecorder.start(500);
    el("startCamBtn").disabled = true;
    el("stopCamBtn").disabled = false;
    el("aiBadge").textContent = "Live AI";
    el("aiBadge").className = "badge badge-ok";
    el("aiStatusText").textContent = `Monitoring ${selectedPatient} via AI pose detection...`;

    camTimer = setInterval(captureAndAnalyzeFrame, 1000);
  } catch (err) {
    if (webcamStream) {
      webcamStream.getTracks().forEach((track) => track.stop());
      webcamStream = null;
      el("webcamVideo").srcObject = null;
    }
    mediaRecorder = null;
    recordedChunks = [];
    recordingPatientCode = null;
    el("startCamBtn").disabled = false;
    el("stopCamBtn").disabled = true;
    showToast("Camera permission denied or unavailable.");
  }
}

function stopWebcam(autoSavedReason = null) {
  if (webcamStopPromise) return webcamStopPromise;
  if (!webcamStream && !camTimer) return;
  clearInterval(camTimer);
  camTimer = null;
  el("startCamBtn").disabled = false;
  el("stopCamBtn").disabled = true;
  el("aiBadge").textContent = "Idle";
  el("aiBadge").className = "badge badge-idle";
  el("aiStatusText").textContent = "Webcam stopped.";

  const recorder = mediaRecorder;
  const stream = webcamStream;
  const stopTracks = () => {
    if (stream) stream.getTracks().forEach((track) => track.stop());
    if (webcamStream === stream) webcamStream = null;
    el("webcamVideo").srcObject = null;
  };
  if (recorder && recorder.state !== "inactive") {
    webcamStopPromise = new Promise((resolve) => {
      recorder.onstop = async () => {
        stopTracks();
        const blob = new Blob(recordedChunks, { type: "video/webm" });
        const patientCode = recordingPatientCode;
        try {
          if (blob.size > 0 && patientCode) {
            const form = new FormData();
            form.append("patient_code", patientCode);
            form.append("video", blob, "recording.webm");
            const response = await fetch("/api/recordings", { method: "POST", body: form });
            const data = await response.json();
            if (!data.ok) throw new Error(data.error || "Recording upload failed.");
            showToast(autoSavedReason
              ? `🚨 ${autoSavedReason} — Video auto-saved!`
              : "Webcam video saved!");
            await loadRecordings();
          }
        } catch (error) {
          showToast(error.message || "Could not save webcam video.");
        } finally {
          recordedChunks = [];
          recordingPatientCode = null;
          if (mediaRecorder === recorder) mediaRecorder = null;
          webcamStopPromise = null;
          resolve();
        }
      };
      recorder.stop();
    });
    return webcamStopPromise;
  }

  stopTracks();
  mediaRecorder = null;
  recordedChunks = [];
  recordingPatientCode = null;
  return Promise.resolve();
}

async function loadRecordings() {
  const list = el("recordingsList");
  try {
    const response = await fetch("/api/recordings");
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || "Could not load recordings.");
    if (!data.recordings.length) {
      list.innerHTML = `<p class="empty-msg">No saved webcam recordings.</p>`;
      return;
    }
    list.innerHTML = data.recordings.map((recording) => {
      const filename = escapeHtml(recording.filename);
      const encodedFilename = encodeURIComponent(recording.filename);
      const patientCode = escapeHtml(recording.patient_code);
      const timestamp = escapeHtml(new Date(recording.created_at).toLocaleString());
      return `
        <div class="recording-item">
          <div class="recording-meta">
            <strong>${patientCode}</strong>
            <span>${filename}</span>
            <time>${timestamp}</time>
          </div>
          <div class="recording-actions">
            <button class="btn btn-secondary btn-sm" onclick="playRecording('${encodedFilename}')">▶ Play</button>
            <button class="btn btn-accent btn-sm" onclick="analyzeSavedRecording(${Number(recording.id)})">🔍 Analyze</button>
            <a class="btn btn-secondary btn-sm" href="/recordings/${encodedFilename}" download title="Download recording">⬇ Download</a>
            <button class="btn btn-danger btn-sm" onclick="deleteSavedRecording(${Number(recording.id)})" title="Delete recording">✕</button>
          </div>
        </div>
      `;
    }).join("");
  } catch (error) {
    list.innerHTML = `<p class="empty-msg">${escapeHtml(error.message || "Could not load recordings.")}</p>`;
  }
}

window.playRecording = function (encodedFilename) {
  const player = el("playbackVideo");
  player.src = `/recordings/${encodedFilename}`;
  player.classList.remove("hidden");
  player.play().catch(() => {});
};

window.analyzeSavedRecording = async function (id) {
  el("aiStatusText").textContent = "Analyzing saved recording with YOLO11 Pose AI...";
  const response = await fetch(`/api/recordings/${id}/analyze`, { method: "POST" });
  const data = await response.json();
  if (!data.ok) {
    el("aiStatusText").textContent = data.error || "Recording analysis failed.";
    showToast(data.error || "Recording analysis failed.");
    return;
  }
  if (data.preview_image) el("aiPreviewImg").src = data.preview_image;
  el("aiStatusText").textContent = data.message;
  if (data.flagged_frames > 0) playBeep();
  showToast(data.message);
  fetchDashboard();
};

window.deleteSavedRecording = async function (id) {
  if (!confirm("Delete this saved webcam recording?")) return;
  const response = await fetch(`/api/recordings/${id}`, { method: "DELETE" });
  const data = await response.json();
  showToast(data.message || data.error || "Could not delete recording.");
  if (!data.ok) return;
  await loadRecordings();
};

async function captureAndAnalyzeFrame() {
  if (isAnalyzingFrame || !webcamStream || !selectedPatient) return;
  const video = el("webcamVideo");
  if (!video.videoWidth) return;

  isAnalyzingFrame = true;
  try {
    const canvas = el("captureCanvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d").drawImage(video, 0, 0);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.8));
    const form = new FormData();
    form.append("patient_code", selectedPatient);
    form.append("frame", blob, "frame.jpg");

    const res = await fetch("/api/analyze-frame", { method: "POST", body: form });
    const data = await res.json();
    if (data.ok) {
      if (data.annotated_image) el("aiPreviewImg").src = data.annotated_image;
      el("aiStatusText").textContent = data.message;
      if (
        data.possible_horizontal_posture
        || data.prolonged_inactivity
        || data.abnormal_movement
        || data.alert_triggered
      ) {
        el("aiBadge").textContent = "AI Flag";
        el("aiBadge").className = "badge badge-alert";
        if (data.alert_triggered) {
          playBeep();
          fetchDashboard();
          showToast(`🚨 ${data.detected_alert || "Alert"} detected! ${data.email_status || ""}`);
          if (el("autoStopOnAlert") && el("autoStopOnAlert").checked) {
            stopWebcam(data.detected_alert || "Emergency detected");
          }
        }
      } else {
        el("aiBadge").textContent = "Live AI";
        el("aiBadge").className = "badge badge-ok";
      }
    }
  } catch (_) {
  } finally {
    isAnalyzingFrame = false;
  }
}

el("soundToggleBtn").addEventListener("click", () => {
  soundEnabled = !soundEnabled;
  el("soundToggleBtn").textContent = soundEnabled ? "🔊 Siren: ON" : "🔇 Siren: OFF";
});

el("openRegisterBtn").addEventListener("click", () => el("registerModal").classList.remove("hidden"));
el("closeRegisterBtn").addEventListener("click", () => el("registerModal").classList.add("hidden"));

el("registerForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const formData = Object.fromEntries(new FormData(e.target).entries());
  const res = await fetch("/api/patients", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(formData),
  });
  const data = await res.json();
  if (!data.ok) {
    showToast(data.error || "Registration failed.");
    return;
  }
  e.target.reset();
  el("registerModal").classList.add("hidden");
  showToast(data.message);
  selectedPatient = data.patient_code;
  fetchDashboard();
});

el("readingForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!selectedPatient) {
    showToast("Select a patient first.");
    return;
  }
  const vals = Object.fromEntries(new FormData(e.target).entries());
  await submitReading({ patient_code: selectedPatient, ...vals });
  e.target.reset();
});

el("watchToggleBtn").addEventListener("click", toggleVirtualWatch);
el("crashSimBtn").addEventListener("click", simulateEmergency);
el("startCamBtn").addEventListener("click", startWebcam);
el("stopCamBtn").addEventListener("click", stopWebcam);

fetchDashboard();
loadRecordings();
setInterval(fetchDashboard, 6000);