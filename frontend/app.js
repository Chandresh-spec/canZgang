// Auto-detect backend URL based on how the page is accessed.
// - localhost / 127.0.0.1  → talk directly to Django on port 8000
// - any other host (ngrok) → use the same host (ngrok proxies both the page and the API)
const isLocal = ['localhost', '127.0.0.1'].includes(window.location.hostname);
const BASE_URL = isLocal
    ? `http://127.0.0.1:8000`
    : `${window.location.protocol}//${window.location.host}`;

const API_URL = `${BASE_URL}/api`;
const WS_URL  = isLocal
    ? `ws://127.0.0.1:8000/ws`
    : `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws`;

// Required for ngrok: prevents the interstitial warning page on API requests
const NGROK_HEADER = { 'ngrok-skip-browser-warning': '1' };

const els = {
    toast: document.getElementById('notification-toast'),
    authSection: document.getElementById('auth-section'),
    patientDash: document.getElementById('patient-dashboard'),
    doctorDash: document.getElementById('doctor-dashboard'),
    userInfo: document.getElementById('user-info'),
    userNameDisplay: document.getElementById('user-name-display'),
    tabLogin: document.getElementById('tab-login'),
    tabRegister: document.getElementById('tab-register'),
    loginForm: document.getElementById('login-form'),
    regForm: document.getElementById('register-form'),
    doctorFields: document.getElementById('doctor-fields'),
    doctorsList: document.getElementById('doctors-list'),
    patientConsultations: document.getElementById('patient-consultations-list'),
    doctorRequests: document.getElementById('doctor-requests-list'),
    doctorSessions: document.getElementById('doctor-upcoming-sessions'),
    modal: document.getElementById('video-modal'),
    callStatus: document.getElementById('call-status'),
    localVideo: document.getElementById('local-video'),
    remoteVideo: document.getElementById('remote-video'),
};


// State
let currentUser = null;
let token = localStorage.getItem('token');
let notificationSocket = null;
let callSocket = null;
let currentRoom = null;

// ── WebRTC state ─────────────────────────────────────────────────────────────
let localStream = null;
let peerConnection = null;

const RTC_CONFIG = {
    iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
    ]
};

// ── Deepgram state ──────────────────────────────────────────────────────────
let deepgramSocket = null;
let mediaRecorder = null;
let transcriptAccumulator = "";
const DEEPGRAM_KEY = "15b03a0494028367c804dc3098f5fad9e7e7500f";

// Helpers to show/hide local & remote video
function attachLocalStream(stream) {
    els.localVideo.srcObject = stream;
}
function attachRemoteStream(stream) {
    els.remoteVideo.srcObject = stream;
}

// ── WebSocket signaling handler ───────────────────────────────────────────────
// Extracted: sets up ALL message handling on the call socket.
// Must be called every time a new callSocket is created.
function setupCallSocketHandlers(socket) {
    socket.onmessage = async (e) => {
        const data = JSON.parse(e.data);

        // Chat messages
        if (data.type === 'chat') {
            if (data.sender !== currentUser.role) appendChatMessage(data.sender, data.message);
            return;
        }
        // Typing indicators
        if (data.type === 'typing' && data.sender !== currentUser.role) {
            typingIndicator.classList.remove('hidden');
            chatMessages.scrollTop = chatMessages.scrollHeight;
            return;
        }
        if (data.type === 'stop_typing' && data.sender !== currentUser.role) {
            typingIndicator.classList.add('hidden');
            return;
        }

        // ── Incoming call (patient side) ──────────────────────────────────
        if (data.type === 'incoming_call' && currentUser.role === 'patient') {
            pendingCallSessionId = data.sessionId;
            document.getElementById('caller-name').innerText = 'Doctor is calling...';
            incomingCallModal.classList.remove('hidden');
            return;
        }

        // ── Call ended (remote side hung up) ─────────────────────────────
        if (data.type === 'call_ended') {
            showToast('Call ended by the other user.', 'info');
            document.getElementById('end-call-btn').click();
            return;
        }

        // ── WebRTC signaling ──────────────────────────────────────────────
        // Patient: receive offer from doctor → create answer
        if (data.type === 'webrtc_offer' && currentUser.role === 'patient') {
            if (!peerConnection) await createPeerConnection(false);
            await peerConnection.setRemoteDescription(new RTCSessionDescription(data.sdp));
            const answer = await peerConnection.createAnswer();
            await peerConnection.setLocalDescription(answer);
            signalSend({ 
                type: 'webrtc_answer', 
                sdp: { type: peerConnection.localDescription.type, sdp: peerConnection.localDescription.sdp } 
            });
            return;
        }

        // Doctor: receive answer from patient
        if (data.type === 'webrtc_answer' && currentUser.role === 'doctor') {
            if (peerConnection && peerConnection.signalingState === 'have-local-offer') {
                try {
                    await peerConnection.setRemoteDescription(new RTCSessionDescription(data.sdp));
                } catch (err) {
                    console.error('Failed to set remote answer:', err);
                }
            }
            return;
        }

        // Doctor: patient just joined and is ready, send the offer if we have it
        if (data.type === 'patient_ready' && currentUser.role === 'doctor') {
            if (peerConnection && peerConnection.localDescription) {
                signalSend({ 
                    type: 'webrtc_offer', 
                    sdp: { type: peerConnection.localDescription.type, sdp: peerConnection.localDescription.sdp } 
                });
                els.callStatus.textContent = 'Patient joined, connecting...';
            }
            return;
        }

        // Both: handle incoming ICE candidates
        if (data.type === 'webrtc_ice') {
            if (peerConnection && data.candidate) {
                try {
                    await peerConnection.addIceCandidate(new RTCIceCandidate(data.candidate));
                } catch (err) {
                    console.warn('ICE candidate error:', err);
                }
            }
            return;
        }
    };
}

// Send a message through the call socket
function signalSend(msg) {
    if (callSocket && callSocket.readyState === WebSocket.OPEN) {
        callSocket.send(JSON.stringify(msg));
    }
}

// Create an RTCPeerConnection, add local tracks, wire up events
async function createPeerConnection(isOfferer) {
    // Get camera + mic
    try {
        localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    } catch (err) {
        showToast('Camera/microphone access denied.', 'error');
        console.error(err);
        throw err;
    }

    attachLocalStream(localStream);

    peerConnection = new RTCPeerConnection(RTC_CONFIG);

    // Add local tracks to the connection
    localStream.getTracks().forEach(track => peerConnection.addTrack(track, localStream));

    // When remote tracks arrive, show them
    peerConnection.ontrack = (event) => {
        attachRemoteStream(event.streams[0]);
        els.callStatus.textContent = 'Connected';
    };

    // Send ICE candidates to the other peer via signaling
    peerConnection.onicecandidate = (event) => {
        if (event.candidate) {
            signalSend({ type: 'webrtc_ice', candidate: event.candidate.toJSON() });
        }
    };

    peerConnection.onconnectionstatechange = () => {
        const state = peerConnection.connectionState;
        if (state === 'connected') els.callStatus.textContent = 'Connected';
        if (state === 'disconnected' || state === 'failed') {
            showToast('Connection lost. Please end and retry.', 'error');
            els.callStatus.textContent = 'Disconnected';
        }
    };

    return peerConnection;
}

// Clean up peer connection and local media
function cleanupCall() {
    if (localStream) {
        localStream.getTracks().forEach(t => t.stop());
        localStream = null;
    }
    if (peerConnection) {
        peerConnection.close();
        peerConnection = null;
    }
    if (els.localVideo) els.localVideo.srcObject = null;
    if (els.remoteVideo) els.remoteVideo.srcObject = null;

    // Cleanup Deepgram
    if (deepgramSocket) {
        deepgramSocket.close();
        deepgramSocket = null;
    }
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        mediaRecorder.stop();
        mediaRecorder = null;
    }
}

// ── startCall ─────────────────────────────────────────────────────────────────
// isInitiator = true  → doctor starts the call (creates offer)
// isInitiator = false → patient joins (will wait for offer)
window.startCall = async (sessionId, isInitiator = false) => {
    currentRoom = sessionId;

    // Ensure we have a signaling socket for this consultation room
    if (!callSocket || callSocket.readyState !== WebSocket.OPEN) {
        callSocket = new WebSocket(`${WS_URL}/call/${sessionId}/`);
        setupCallSocketHandlers(callSocket);
    }

    // Show the video modal immediately
    els.modal.classList.remove('hidden');
    els.callStatus.textContent = 'Setting up camera...';

    try {
        if (isInitiator && currentUser.role === 'doctor') {
            // ── Doctor side: create offer ──────────────────────────────
            await createPeerConnection(true);

            const offer = await peerConnection.createOffer();
            await peerConnection.setLocalDescription(offer);

            // Wait for socket to open, then send offer + incoming_call notification
            const sendOffer = () => {
                signalSend({ type: 'incoming_call', sessionId });
                signalSend({ 
                    type: 'webrtc_offer', 
                    sdp: { type: peerConnection.localDescription.type, sdp: peerConnection.localDescription.sdp } 
                });
            };

            if (callSocket.readyState === WebSocket.OPEN) {
                sendOffer();
            } else {
                callSocket.onopen = sendOffer;
            }
            els.callStatus.textContent = 'Waiting for patient...';

            // ── Deepgram Reconstruction ──────────────────────────────────────
            // Only doctor transcribes their own voice
            transcriptAccumulator = "";
            const dgUrl = "wss://api.deepgram.com/v1/listen?punctuate=true";
            deepgramSocket = new WebSocket(dgUrl, ['token', DEEPGRAM_KEY]);

            deepgramSocket.onopen = () => {
                console.log("Deepgram connected");
                
                if (localStream && localStream.getAudioTracks().length > 0) {
                    try {
                        // Isolate audio track to avoid issues with multi-track streams
                        const audioStream = new MediaStream(localStream.getAudioTracks());
                        
                        const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
                        let mimeType = types.find(t => MediaRecorder.isTypeSupported(t));
                        
                        if (!mimeType) {
                            console.warn("No preferred mimeType supported, letting browser decide");
                            mediaRecorder = new MediaRecorder(audioStream);
                        } else {
                            mediaRecorder = new MediaRecorder(audioStream, { mimeType });
                        }

                        mediaRecorder.ondataavailable = (event) => {
                            if (event.data.size > 0 && deepgramSocket.readyState === WebSocket.OPEN) {
                                deepgramSocket.send(event.data);
                            }
                        };
                        mediaRecorder.start(250);
                    } catch (e) {
                        console.error("MediaRecorder failed to start:", e);
                    }
                }
            };

            deepgramSocket.onmessage = (message) => {
                const received = JSON.parse(message.data);
                if (received.channel && received.channel.alternatives && received.channel.alternatives[0]) {
                    const transcript = received.channel.alternatives[0].transcript;
                    if (transcript && received.is_final) {
                        transcriptAccumulator += transcript + " ";
                        console.log("Transcript:", transcript);
                    }
                }
            };

            deepgramSocket.onerror = (err) => console.error("Deepgram Error:", err);
            deepgramSocket.onclose = () => console.log("Deepgram disconnected");

        } else if (!isInitiator && currentUser.role === 'patient') {
            // ── Patient side: wait for offer ───────────────────────────
            // createPeerConnection is called when the offer arrives (inside setupCallSocketHandlers)
            // But we still need the local stream ready and socket set up
            els.callStatus.textContent = 'Waiting for doctor...';

            const sendReady = () => {
                signalSend({ type: 'patient_ready', sessionId });
            };

            if (callSocket.readyState === WebSocket.OPEN) {
                sendReady();
            } else {
                callSocket.onopen = sendReady;
            }
        }
    } catch (err) {
        showToast('Failed to start video call.', 'error');
        console.error(err);
        cleanupCall();
        els.modal.classList.add('hidden');
    }
};

// ── Incoming / Outgoing call modals ──────────────────────────────────────────
const incomingCallModal = document.getElementById('incoming-call-modal');
let pendingCallSessionId = null;

document.getElementById('accept-call-btn').addEventListener('click', () => {
    incomingCallModal.classList.add('hidden');
    if (pendingCallSessionId) {
        window.startCall(pendingCallSessionId, false);
    }
});

document.getElementById('reject-call-btn').addEventListener('click', () => {
    incomingCallModal.classList.add('hidden');
    if (callSocket) {
        callSocket.send(JSON.stringify({ type: 'chat', sender: 'patient', message: 'Patient declined the call.' }));
    }
    pendingCallSessionId = null;
});

// ── Mute / Camera / End Call controls ────────────────────────────────────────
let isMuted = false;
let isCameraOff = false;

document.getElementById('mute-btn').addEventListener('click', (e) => {
    if (!localStream) return;
    isMuted = !isMuted;
    localStream.getAudioTracks().forEach(t => { t.enabled = !isMuted; });
    e.target.textContent = isMuted ? 'Unmute' : 'Mute';
});

document.getElementById('camera-btn').addEventListener('click', (e) => {
    if (!localStream) return;
    isCameraOff = !isCameraOff;
    localStream.getVideoTracks().forEach(t => { t.enabled = !isCameraOff; });
    e.target.textContent = isCameraOff ? 'Camera On' : 'Camera Off';
});

document.getElementById('end-call-btn').addEventListener('click', (e) => {
    // Notify the other user
    if (e.isTrusted && callSocket && callSocket.readyState === WebSocket.OPEN) {
        callSocket.send(JSON.stringify({ type: 'call_ended' }));
    }

    cleanupCall();

    // Upload transcript if we have one (Doctor only)
    if (currentUser.role === 'doctor' && transcriptAccumulator.trim() && currentRoom) {
        console.log("Uploading transcript...");
        apiPost(`/consultations/${currentRoom}/upload-transcript/`, {
            transcript: transcriptAccumulator.trim()
        }).then(res => {
            console.log("Transcript upload response:", res);
        }).catch(err => {
            console.error("Transcript upload failed:", err);
        });
    }

    if (callSocket) {
        callSocket.close();
        callSocket = null;
    }

    isMuted = false;
    isCameraOff = false;
    document.getElementById('mute-btn').textContent = 'Mute';
    document.getElementById('camera-btn').textContent = 'Camera Off';
    els.modal.classList.add('hidden');
    els.callStatus.textContent = 'Connecting...';
    currentRoom = null;
});

// Util
const showToast = (msg, type = 'info') => {
    els.toast.textContent = msg;
    els.toast.className = `toast show`;
    if (type === 'error') els.toast.style.borderLeftColor = 'var(--danger)';
    if (type === 'success' || type === 'accepted') els.toast.style.borderLeftColor = 'var(--success)';
    setTimeout(() => { els.toast.className = 'toast hidden'; }, 4000);
};

// Init
async function init() {
    if (token) {
        try {
            const res = await fetch(`${API_URL}/me/`, {
                headers: { 'Authorization': `Bearer ${token}`, ...NGROK_HEADER }
            });
            if (res.ok) {
                currentUser = await res.json();
                showDashboard();
                connectWebSocket();
            } else {
                logout();
            }
        } catch (e) { logout(); }
    } else {
        showAuth();
    }
}

// UI Toggles
function showAuth() {
    els.authSection.classList.remove('hidden');
    els.patientDash.classList.add('hidden');
    els.doctorDash.classList.add('hidden');
    els.userInfo.classList.add('hidden');
}

function showDashboard() {
    els.authSection.classList.add('hidden');
    els.userInfo.classList.remove('hidden');
    els.userNameDisplay.textContent = `${currentUser.first_name || currentUser.username} (${currentUser.role})`;

    if (currentUser.role === 'patient') {
        els.patientDash.classList.remove('hidden');
        loadPatientConsultations();
    } else {
        els.doctorDash.classList.remove('hidden');
        loadDoctorDashboard();
    }
}

function logout() {
    token = null;
    currentUser = null;
    localStorage.removeItem('token');
    if (notificationSocket) notificationSocket.close();
    showAuth();
}

document.getElementById('logout-btn').addEventListener('click', logout);

// Auth Logic
window.switchAuth = (tab) => {
    if (tab === 'login') {
        els.tabLogin.classList.add('active');
        els.tabRegister.classList.remove('active');
        els.loginForm.classList.remove('hidden');
        els.regForm.classList.add('hidden');
    } else {
        els.tabRegister.classList.add('active');
        els.tabLogin.classList.remove('active');
        els.regForm.classList.remove('hidden');
        els.loginForm.classList.add('hidden');
    }
};

document.getElementById('reg-role').addEventListener('change', (e) => {
    if (e.target.value === 'doctor') {
        els.doctorFields.classList.remove('hidden');
    } else {
        els.doctorFields.classList.add('hidden');
    }
});

els.loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = document.getElementById('login-username').value;
    const password = document.getElementById('login-password').value;

    try {
        const res = await fetch(`${API_URL}/login/`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...NGROK_HEADER },
            body: JSON.stringify({ username, password })
        });
        const data = await res.json();
        if (res.ok) {
            token = data.access;
            localStorage.setItem('token', token);
            await init();
        } else {
            showToast('Login failed', 'error');
        }
    } catch (err) { showToast('Error linking backend', 'error'); }
});

els.regForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = {
        username: document.getElementById('reg-username').value,
        email: document.getElementById('reg-email').value,
        password: document.getElementById('reg-password').value,
        role: document.getElementById('reg-role').value
    };
    try {
        const res = await fetch(`${API_URL}/register/`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...NGROK_HEADER },
            body: JSON.stringify(data)
        });

        let responseData;
        try {
            responseData = await res.json();
        } catch (e) {
            responseData = null;
        }

        if (res.ok) {
            showToast('Registration completely successful! You can log in now.', 'success');
            els.regForm.reset();
            switchAuth('login');
        } else {
            const errorMsg = responseData?.detail || responseData?.message || 'Registration failed due to invalid data';
            showToast(`Error: ${errorMsg}`, 'error');
        }
    } catch (err) { showToast('API connection failed. Please try again.', 'error'); }
});

// APIs
async function apiGet(endpoint) {
    const res = await fetch(`${API_URL}${endpoint}`, {
        headers: { 'Authorization': `Bearer ${token}`, ...NGROK_HEADER }
    });
    return res.json();
}

async function apiPost(endpoint, body) {
    const res = await fetch(`${API_URL}${endpoint}`, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            ...NGROK_HEADER
        },
        body: JSON.stringify(body)
    });
    return res.json();
}

async function apiDelete(endpoint) {
    const res = await fetch(`${API_URL}${endpoint}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${token}`, ...NGROK_HEADER }
    });
    if (!res.ok) throw new Error('Delete failed');
    return true;
}

// Patient Features
document.getElementById('find-doctors-btn').addEventListener('click', () => {
    if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(async position => {
            const lat = position.coords.latitude;
            const lng = position.coords.longitude;
            const doctors = await apiGet(`/doctors/?lat=${lat}&lng=${lng}`);
            renderDoctors(doctors);
        }, err => { showToast('Location access denied. Shows all doctors instead.', 'error'); fetchAllDoctors(); });
    } else {
        fetchAllDoctors();
    }
});

async function fetchAllDoctors() {
    const doctors = await apiGet(`/doctors/`);
    renderDoctors(doctors);
}

function renderDoctors(doctors) {
    els.doctorsList.classList.remove('hidden');
    els.doctorsList.innerHTML = doctors.map(d => `
        <div class="doctor-card card">
            <div class="doctor-name">Dr. ${d.user.first_name || d.user.username}</div>
            <div class="doctor-spec">${d.specialization}</div>
            <div class="doctor-meta">
                <span>Exp: ${d.experience}y</span>
                <span>⭐ ${d.rating > 0 ? d.rating.toFixed(1) : 'N/A'}</span>
                <span>Distance: ${d.distance ? d.distance.toFixed(1) + 'km' : 'N/A'}</span>
            </div>
            <div class="doctor-card-actions">
                <button class="btn-primary" onclick="bookSession(${d.user.id})">Book Session</button>
                <button class="btn-secondary" onclick="openReviews(${d.user.id}, 'Dr. ${(d.user.first_name || d.user.username).replace(/'/g, "\\'")}')">Reviews</button>
            </div>
        </div>
    `).join('');
}

window.bookSession = async (doctorId) => {
    // For demo, book exactly 1 minute from now to test UI enabling.
    const requested_time = new Date(Date.now() + 60000).toISOString();
    await apiPost(`/consultations/`, {
        doctor_id: doctorId,
        requested_time: requested_time
    });
    showToast('Consultation requested!', 'success');
    loadPatientConsultations();
};

async function loadPatientConsultations() {
    const sessions = await apiGet(`/consultations/`);

    // Split into Active (requested/accepted) and History (rejected/completed)
    const active = sessions.filter(s => s.status === 'requested' || s.status === 'accepted');
    const history = sessions.filter(s => s.status === 'rejected' || s.status === 'completed');

    let html = '';

    if (active.length > 0) {
        html += '<h3 style="margin-bottom:10px; color:var(--text-secondary);">Active Consultations</h3>';
        html += active.map(s => renderSessionRow(s)).join('');
    }

    if (history.length > 0) {
        html += '<h3 style="margin-top:20px; margin-bottom:10px; color:var(--text-secondary);">History</h3>';
        html += history.map(s => renderSessionRow(s)).join('');
    }

    els.patientConsultations.innerHTML = html || '<div class="item-subtitle">No consultations found</div>';
}

// Doctor Features
async function loadDoctorDashboard() {
    const sessions = await apiGet(`/consultations/`);
    const requests = sessions.filter(s => s.status === 'requested');
    const upcoming = sessions.filter(s => s.status === 'accepted');
    const history = sessions.filter(s => s.status === 'rejected' || s.status === 'completed');

    els.doctorRequests.innerHTML = requests.map(s => `
        <div class="list-item">
            <div class="item-details">
                <div class="item-title">Patient: ${s.patient.username}</div>
                <div class="item-subtitle">${new Date(s.requested_time).toLocaleString()}</div>
            </div>
            <div class="item-actions">
                <button class="btn-success" onclick="updateSession(${s.id}, 'accept')">Accept</button>
                <button class="btn-secondary" onclick="updateSession(${s.id}, 'reject')">Reject</button>
                <button class="btn-danger" onclick="deleteSession(${s.id})">Delete</button>
            </div>
        </div>
    `).join('') || '<div class="item-subtitle">No incoming requests</div>';

    let sessionsHtml = '';
    if (upcoming.length > 0) {
        sessionsHtml += '<h3 style="margin-bottom:10px; color:var(--text-secondary);">Upcoming</h3>';
        sessionsHtml += upcoming.map(s => renderSessionRow(s)).join('');
    }
    if (history.length > 0) {
        sessionsHtml += '<h3 style="margin-top:20px; margin-bottom:10px; color:var(--text-secondary);">History</h3>';
        sessionsHtml += history.map(s => renderSessionRow(s)).join('');
    }

    els.doctorSessions.innerHTML = sessionsHtml || '<div class="item-subtitle">No sessions found</div>';
}

window.updateSession = async (id, action) => {
    await apiPost(`/consultations/${id}/${action}/`, {});
    loadDoctorDashboard();
};

window.deleteSession = async (id) => {
    if (true) {
        try {
            await apiDelete(`/consultations/${id}/`);
            showToast('Consultation deleted successfully', 'success');
            if (currentUser.role === 'patient') {
                loadPatientConsultations();
            } else {
                loadDoctorDashboard();
            }
        } catch (e) {
            console.error("DELETE ERROR:", e);
            showToast('Failed to delete consultation: ' + e.message, 'error');
        }
    }
};

// Common Render
function renderSessionRow(s) {
    const otherUser = currentUser.role === 'patient' ? `Dr. ${s.doctor.username}` : s.patient.username;
    const time = new Date(s.requested_time);

    // Allow starting video call if session is accepted (only doctor can start)
    const canStart = s.status === 'accepted';
    const isDoctor = currentUser.role === 'doctor';

    let btnHtml = `<span class="status-badge status-${s.status}">${s.status}</span>`;

    // Always show a chat button, but change text/action based on status
    if (canStart) {
        btnHtml += `<button class="btn-secondary" onclick="openChat(${s.id}, '${otherUser.replace("'", "\\'")}', true)" style="margin-left: 5px; margin-right: 5px;">Chat</button>`;
        if (isDoctor) {
            btnHtml += `<button class="btn-primary" onclick="startCall(${s.id}, true)">Start Video Call</button>`;
        }
    } else if (s.status !== 'requested') {
        // For completed/rejected sessions that aren't fresh requests, let them view history
        btnHtml += `<button class="btn-secondary" onclick="openChat(${s.id}, '${otherUser.replace("'", "\\'")}', false)" style="margin-left: 5px; margin-right: 5px;">View Chat History</button>`;
    }

    if (s.transcript_pdf) {
        btnHtml += `<a href="${s.transcript_pdf}" target="_blank" class="btn-primary" style="margin-left: 5px; text-decoration: none; display: inline-block;">Download Transcript</a>`;
    }

    btnHtml += `<button class="btn-danger" style="margin-left: 5px;" onclick="deleteSession(${s.id})">Delete</button>`;


    return `
        <div class="list-item">
            <div class="item-details">
                <div class="item-title">${otherUser}</div>
                <div class="item-subtitle">${time.toLocaleString()}</div>
            </div>
            <div class="item-actions">
                ${btnHtml}
            </div>
        </div>
    `;
}

// WebSockets
function connectWebSocket() {
    notificationSocket = new WebSocket(`${WS_URL}/notifications/?user_id=${currentUser.id}`);
    notificationSocket.onmessage = (e) => {
        const data = JSON.parse(e.data);
        showToast(data.message, data.type);
        if (currentUser.role === 'patient') loadPatientConsultations();
        else loadDoctorDashboard();
    };
    // Reconnect logic omitted for brevity
}

// Chat Logic
let currentChatSession = null;
const chatModal = document.getElementById('chat-modal');
const chatMessages = document.getElementById('chat-messages');
const chatForm = document.getElementById('chat-form');
const chatInput = document.getElementById('chat-input');
const typingIndicator = document.getElementById('typing-indicator');

window.openChat = async (sessionId, otherUserName, isActive = true) => {
    currentChatSession = sessionId;
    chatModal.classList.remove('hidden');
    chatMessages.innerHTML = ''; // Clear old messages

    document.getElementById('chat-header-title').innerText = otherUserName || 'Chat';
    document.getElementById('chat-status').innerText = isActive ? 'Online' : 'Offline (History)';

    // Show media buttons for Doctors (or both if desired, but logic enforces doctor as initiator)
    if (currentUser.role === 'doctor' && isActive) {
        document.getElementById('chat-audio-btn').classList.remove('hidden');
        document.getElementById('chat-video-btn').classList.remove('hidden');
    } else {
        document.getElementById('chat-audio-btn').classList.add('hidden');
        document.getElementById('chat-video-btn').classList.add('hidden');
    }

    // Disable chat input if viewing history
    chatInput.disabled = !isActive;
    chatForm.querySelector('button[type="submit"]').disabled = !isActive;
    if (!isActive) {
        chatInput.placeholder = "Consultation has ended. Chat is closed.";
    } else {
        chatInput.placeholder = "Type a message...";
    }

    try {
        const history = await apiGet(`/consultations/${sessionId}/messages/`);
        history.forEach(msg => {
            appendChatMessage(msg.sender_role, msg.content, true);
        });
    } catch (e) {
        console.error("Failed to fetch chat history", e);
    }

    // Create new WebSocket specifically for this chat room using Ngrok URL
    if (!callSocket || callSocket.readyState !== WebSocket.OPEN || currentRoom !== sessionId) {
        currentRoom = sessionId;
        if (callSocket) callSocket.close();
        callSocket = new WebSocket(`${WS_URL}/call/${sessionId}/`);
        setupCallSocketHandlers(callSocket);
    }

    // Scroll to bottom
    chatMessages.scrollTop = chatMessages.scrollHeight;
};

window.closeChat = () => {
    chatModal.classList.add('hidden');
};

let typingTimeout;
chatInput.addEventListener('input', () => {
    if (callSocket && callSocket.readyState === WebSocket.OPEN) {
        callSocket.send(JSON.stringify({ type: 'typing', sender: currentUser.role }));

        clearTimeout(typingTimeout);
        typingTimeout = setTimeout(() => {
            callSocket.send(JSON.stringify({ type: 'stop_typing', sender: currentUser.role }));
        }, 2000);
    }
});

chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const msg = chatInput.value.trim();
    if (!msg || !callSocket) return;

    callSocket.send(JSON.stringify({
        type: 'chat',
        message: msg,
        sender: currentUser.role
    }));

    // Also clear typing since message is sent
    callSocket.send(JSON.stringify({ type: 'stop_typing', sender: currentUser.role }));
    clearTimeout(typingTimeout);

    appendChatMessage(currentUser.role, msg);
    chatInput.value = '';
});

function appendChatMessage(sender, msg, isHistory = false) {
    const div = document.createElement('div');
    const isMe = sender === currentUser.role;

    div.className = `chat-bubble ${isMe ? 'sent' : 'received'}`;

    const timeString = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    div.innerHTML = `
        <div class="bubble-sender">${isMe ? 'You' : (sender === 'doctor' ? 'Doctor' : 'Patient')}</div>
        <div class="bubble-text">${msg}</div>
        <div class="bubble-meta">
            ${timeString}
        </div>
    `;

    chatMessages.appendChild(div);
    if (!isHistory) {
        chatMessages.scrollTop = chatMessages.scrollHeight;
    }
}

// Media Action Buttons Inside Chat
document.getElementById('chat-video-btn').addEventListener('click', () => {
    if (currentUser.role === 'doctor') {
        isCameraOff = false;
        startCall(currentChatSession, true);
    }
});
document.getElementById('chat-audio-btn').addEventListener('click', () => {
    if (currentUser.role === 'doctor') {
        isCameraOff = true;
        startCall(currentChatSession, true);
    }
});


// Run
init();

// ==================== REVIEW / FEEDBACK SYSTEM ====================
let currentReviewDoctorId = null;
let selectedRating = 0;

window.openReviews = async (doctorId, doctorName) => {
    currentReviewDoctorId = doctorId;
    selectedRating = 0;
    document.getElementById('reviews-doctor-name').innerText = `${doctorName} — Reviews`;
    document.getElementById('reviews-modal').classList.remove('hidden');
    document.getElementById('review-comment').value = '';

    // Reset stars
    document.querySelectorAll('.star-btn').forEach(s => s.classList.remove('active'));

    // Show review form only for patients
    if (currentUser && currentUser.role === 'patient') {
        document.getElementById('review-form-section').classList.remove('hidden');
    } else {
        document.getElementById('review-form-section').classList.add('hidden');
    }

    // Load reviews
    await loadReviews(doctorId);
};

window.closeReviews = () => {
    document.getElementById('reviews-modal').classList.add('hidden');
    currentReviewDoctorId = null;
};

async function loadReviews(doctorId) {
    const reviewsList = document.getElementById('reviews-list');
    reviewsList.innerHTML = '<div class="item-subtitle">Loading reviews...</div>';
    try {
        const reviews = await apiGet(`/doctors/${doctorId}/reviews/`);
        if (reviews.length === 0) {
            reviewsList.innerHTML = '<div class="item-subtitle" style="text-align:center;padding:2rem;">No reviews yet. Be the first to review!</div>';
        } else {
            reviewsList.innerHTML = reviews.map(r => `
                <div class="review-card">
                    <div class="review-header">
                        <span class="review-author">${r.patient.first_name || r.patient.username}</span>
                        <span class="review-stars">${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</span>
                    </div>
                    <div class="review-comment">${r.comment}</div>
                    <div class="review-date">${new Date(r.created_at).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })}</div>
                </div>
            `).join('');
        }
    } catch (e) {
        reviewsList.innerHTML = '<div class="item-subtitle">Failed to load reviews.</div>';
    }
}

// Star rating interactive selection
document.querySelectorAll('.star-btn').forEach(star => {
    star.addEventListener('click', () => {
        selectedRating = parseInt(star.dataset.rating);
        document.querySelectorAll('.star-btn').forEach(s => {
            s.classList.toggle('active', parseInt(s.dataset.rating) <= selectedRating);
        });
    });

    star.addEventListener('mouseenter', () => {
        const hoverVal = parseInt(star.dataset.rating);
        document.querySelectorAll('.star-btn').forEach(s => {
            s.classList.toggle('hover', parseInt(s.dataset.rating) <= hoverVal);
        });
    });

    star.addEventListener('mouseleave', () => {
        document.querySelectorAll('.star-btn').forEach(s => s.classList.remove('hover'));
    });
});

// Submit review
document.getElementById('submit-review-btn').addEventListener('click', async () => {
    const comment = document.getElementById('review-comment').value.trim();

    if (!selectedRating) {
        showToast('Please select a star rating', 'error');
        return;
    }
    if (!comment) {
        showToast('Please write a comment', 'error');
        return;
    }

    try {
        const res = await fetch(`${API_URL}/doctors/${currentReviewDoctorId}/reviews/`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                doctor_id: currentReviewDoctorId,
                rating: selectedRating,
                comment: comment
            })
        });

        if (res.ok) {
            showToast('Review submitted successfully!', 'success');
            document.getElementById('review-comment').value = '';
            selectedRating = 0;
            document.querySelectorAll('.star-btn').forEach(s => s.classList.remove('active'));
            await loadReviews(currentReviewDoctorId);
            // Hide form section after successful submission
            document.getElementById('review-form-section').classList.add('hidden');
        } else {
            const data = await res.json();
            if (res.status === 400 && JSON.stringify(data).includes('unique')) {
                showToast('You have already reviewed this doctor', 'error');
            } else {
                showToast(data.detail || 'Failed to submit review', 'error');
            }
        }
    } catch (e) {
        showToast('Error submitting review', 'error');
    }
});


