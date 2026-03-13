// =============================================
// AI BOOKING CHAT ASSISTANT
// =============================================

let patientLat = null;
let patientLon  = null;

function openAIChat() {
    document.getElementById('ai-chat-modal').classList.remove('hidden');
    document.getElementById('ai-chat-input').focus();

    // Silently grab the user's location so the auto-booking can use it
    if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
            (pos) => {
                patientLat = pos.coords.latitude;
                patientLon = pos.coords.longitude;
            },
            () => {
                // Fallback to Mangaluru coordinates if location is denied
                patientLat = 12.9141;
                patientLon = 74.8560;
            }
        );
    } else {
        patientLat = 12.9141;
        patientLon = 74.8560;
    }
}

function closeAIChat() {
    document.getElementById('ai-chat-modal').classList.add('hidden');
}

function appendAIMessage(text, role) {
    const container = document.getElementById('ai-chat-messages');
    const div = document.createElement('div');
    div.className = `ai-msg ${role}`;
    div.innerHTML = `<span>${text}</span>`;
    container.appendChild(div);
    container.scrollTop = container.scrollHeight;
}

async function sendAIMessage() {
    const input = document.getElementById('ai-chat-input');
    const message = input.value.trim();
    if (!message) return;

    // Show user message in chat
    appendAIMessage(message, 'user');
    input.value = '';

    // Disable send button, show typing animation
    const sendBtn = document.getElementById('ai-send-btn');
    sendBtn.disabled = true;
    document.getElementById('ai-typing').classList.remove('hidden');

    try {
        const token = localStorage.getItem('token');
        const response = await fetch(`${API_URL}/chat/`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                message: message,
                lat: patientLat,
                lon: patientLon
            })
        });

        const data = await response.json();
        document.getElementById('ai-typing').classList.add('hidden');

        if (response.ok) {
            appendAIMessage(data.reply, 'bot');

            // If booking was confirmed, refresh the consultations list automatically
            if (data.intent === 'book' && data.reply && data.reply.startsWith('✅')) {
                setTimeout(() => {
                    if (typeof loadPatientConsultations === 'function') loadPatientConsultations();
                    showToast('🤖 Appointment auto-booked by AI!', 'success');
                }, 1200);
            }
        } else {
            const errMsg = data.reply || data.detail || `Server error (${response.status}). Try logging out and back in.`;
            appendAIMessage(errMsg, 'bot');
        }
    } catch (err) {
        document.getElementById('ai-typing').classList.add('hidden');
        appendAIMessage('Connection error. Please check your internet and try again.', 'bot');
        console.error('AI chat error:', err);
    } finally {
        sendBtn.disabled = false;
        input.focus();
    }
}
