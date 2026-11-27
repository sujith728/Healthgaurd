document.addEventListener("DOMContentLoaded", () => {
  const toastEl = document.getElementById("toast");
  const registerModal = document.getElementById("registerModal");
  const patientModal = document.getElementById("patientModal");
  const patientModalBody = document.getElementById("patientModalBody");

  const registerForm = document.getElementById("registerForm");
  const readingForm = document.getElementById("readingForm");
  const readingResult = document.getElementById("readingResult");

  const cameraPatientSelect = document.getElementById("cameraPatient");
  const webcamVideo = document.getElementById("webcamVideo");
  const captureCanvas = document.getElementById("captureCanvas");
  const startWebcamBtn = document.getElementById("startWebcamBtn");
  const stopWebcamBtn = document.getElementById("stopWebcamBtn");
  const webcamStatus = document.getElementById("webcamStatus");

  const videoUploadForm = document.getElementById("videoUploadForm");
  const videoFileInput = document.getElementById("videoFile");
  const analyzeVideoBtn = document.getElementById("analyzeVideoBtn");
  const videoResult = document.getElementById("videoResult");

  let webcamStream = null;
  let frameTimer = null;
  let frameBusy = false;

  function showToast(message, isError = false) {
    toastEl.textContent = message;
    toastEl.classList.toggle("error", isError);
    toastEl.classList.remove("hidden");
    setTimeout(() => toastEl.classList.add("hidden"), 4000);
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function openModal(modal) {
    modal.classList.remove("hidden");
  }

  function closeModal(modal) {
    modal.classList.add("hidden");
  }

  document.getElementById("openRegisterBtn").addEventListener("click", () => {
    openModal(registerModal);
  });

  document.querySelectorAll("[data-close-modal]").forEach((el) => {
    el.addEventListener("click", () => {
      const target = document.getElementById(el.dataset.closeModal);
      if (target) closeModal(target);
    });
  });

  // Register patient -> POST /api/patients
  registerForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = Object.fromEntries(new FormData(registerForm).entries());
    try {
      const res = await fetch("/api/patients", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        showToast(data.error || "Could not register patient.", true);
        return;
      }
      showToast(data.message);
      closeModal(registerModal);
      setTimeout(() => window.location.reload(), 600);
    } catch (err) {
      showToast("Network error while registering patient.", true);
    }
  });

  // Quick-fill demo helpers
  document.getElementById("fillNormalBtn").addEventListener("click", () => {
    document.getElementById("heart_rate").value = "76";
    document.getElementById("spo2").value = "98";
    document.getElementById("systolic").value = "118";
    document.getElementById("diastolic").value = "76";
    document.getElementById("temperature").value = "98.6";
  });

  document.getElementById("fillAlertBtn").addEventListener("click", () => {
    document.getElementById("heart_rate").value = "138";
    document.getElementById("spo2").value = "89";
    document.getElementById("systolic").value = "172";
    document.getElementById("diastolic").value = "105";
    document.getElementById("temperature").value = "101.8";
  });

  // Save health reading -> POST /api/readings
  readingForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = Object.fromEntries(new FormData(readingForm).entries());
    try {
      const res = await fetch("/api/readings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        readingResult.textContent = data.error || "Failed to save reading.";
        readingResult.className = "status-box alert";
        return;
      }
      const isAlert = data.status === "ALERT";
      readingResult.textContent = `${data.status}: ${data.message}`;
      readingResult.className = `status-box ${isAlert ? "alert" : "ok"}`;
      showToast(data.message, isAlert);
      setTimeout(() => window.location.reload(), 1000);
    } catch (err) {
      showToast("Network error while saving reading.", true);
    }
  });

  // Webcam monitoring -> POST /api/analyze-frame
  async function captureAndAnalyzeFrame() {
    if (frameBusy || !webcamStream) return;
    const code = cameraPatientSelect.value;
    if (!code) {
      webcamStatus.textContent = "Please select a patient to analyze frames.";
      webcamStatus.className = "status-box alert";
      return;
    }
    if (webcamVideo.videoWidth === 0 || webcamVideo.videoHeight === 0) return;

    frameBusy = true;
    captureCanvas.width = webcamVideo.videoWidth;
    captureCanvas.height = webcamVideo.videoHeight;
    const ctx = captureCanvas.getContext("2d");
    ctx.drawImage(webcamVideo, 0, 0, captureCanvas.width, captureCanvas.height);

    captureCanvas.toBlob(
      async (blob) => {
        if (!blob) {
          frameBusy = false;
          return;
        }
        const formData = new FormData();
        formData.append("patient_code", code);
        formData.append("frame", blob, "frame.jpg");

        try {
          const res = await fetch("/api/analyze-frame", {
            method: "POST",
            body: formData,
          });
          const data = await res.json();
          if (!res.ok || !data.ok) {
            webcamStatus.textContent = data.error || "Frame analysis failed.";
            webcamStatus.className = "status-box alert";
          } else {
            const flagged = Boolean(data.possible_horizontal_posture);
            webcamStatus.textContent = `People detected: ${data.people} — ${data.message}`;
            webcamStatus.className = `status-box ${flagged ? "alert" : "ok"}`;
          }
        } catch (err) {
          webcamStatus.textContent = "Network error sending webcam frame.";
          webcamStatus.className = "status-box alert";
        } finally {
          frameBusy = false;
        }
      },
      "image/jpeg",
      0.8
    );
  }

  startWebcamBtn.addEventListener("click", async () => {
    if (!cameraPatientSelect.value) {
      showToast("Select a patient under AI camera monitoring first.", true);
      return;
    }
    try {
      webcamStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      webcamVideo.srcObject = webcamStream;
      startWebcamBtn.disabled = true;
      stopWebcamBtn.disabled = false;
      webcamStatus.textContent = "Webcam active. Sampling frames every 3 seconds (first run downloads YOLO model)...";
      webcamStatus.className = "status-box";
      frameTimer = setInterval(captureAndAnalyzeFrame, 3000);
    } catch (err) {
      webcamStatus.textContent = `Could not access webcam: ${err.message}`;
      webcamStatus.className = "status-box alert";
    }
  });

  function stopWebcam() {
    if (frameTimer) {
      clearInterval(frameTimer);
      frameTimer = null;
    }
    if (webcamStream) {
      webcamStream.getTracks().forEach((t) => t.stop());
      webcamStream = null;
    }
    webcamVideo.srcObject = null;
    startWebcamBtn.disabled = false;
    stopWebcamBtn.disabled = true;
    webcamStatus.textContent = "Webcam stopped.";
    webcamStatus.className = "status-box";
  }

  stopWebcamBtn.addEventListener("