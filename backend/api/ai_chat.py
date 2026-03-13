import os
import json
import re
from datetime import datetime, timedelta
import google.generativeai as genai

GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "AIzaSyA1FVLr_jit4EfqYMgRbTlBvNp9p3TgJgs")

def get_model(model_name='gemini-2.5-flash'):
    """Configure and return a Gemini model instance."""
    genai.configure(api_key=GEMINI_API_KEY)
    return genai.GenerativeModel(model_name)

def parse_booking_intent(user_message: str, patient_lat: float = None, patient_lon: float = None):
    """
    Send patient's message to Gemini with a structured prompt.
    Ask Gemini to return a JSON object with:
      - intent: "book" | "info" | "cancel" | "other"
      - time_start: ISO 8601 datetime string (if booking intent)
      - time_end: ISO 8601 datetime string (if booking intent)
      - reply: a friendly text response to show the user
    """
    today = datetime.now()
    system_context = f"""You are an AI medical assistant for a telemedicine platform.
Today's date is {today.strftime('%Y-%m-%d %A')}. Current time: {today.strftime('%H:%M')}.

When a user asks to book a doctor appointment:
1. Extract the time range they mentioned (e.g. "between 10 AM and 1 PM" = 10:00 to 13:00 today).
2. Respond ONLY with a raw JSON object (no markdown, no backticks) with these exact fields:
   - "intent": one of "book", "cancel", "info", "other"
   - "time_start": ISO 8601 string if intent is "book", else null
   - "time_end": ISO 8601 string if intent is "book", else null
   - "reply": a short, friendly conversational reply to show the patient

Examples:
If user says "Book the nearest doctor for tomorrow morning at 10 AM":
{{"intent": "book", "time_start": "{(today + timedelta(days=1)).strftime('%Y-%m-%d')}T10:00:00", "time_end": "{(today + timedelta(days=1)).strftime('%Y-%m-%d')}T10:30:00", "reply": "I'll find the best available doctor near you for tomorrow at 10 AM!"}}

If user says "show me available doctors":
{{"intent": "info", "time_start": null, "time_end": null, "reply": "I can help you find available doctors nearby. Would you like to book an appointment?"}}

If the message is a general greeting or question:
{{"intent": "other", "time_start": null, "time_end": null, "reply": "Hello! I'm your AI health assistant. I can help you book appointments with nearby doctors. Try saying: 'Book the nearest doctor for today at 2 PM'."}}
"""

    try:
        model = get_model('gemini-2.5-flash')
        response = model.generate_content(f"{system_context}\n\nPatient message: {user_message}")
        raw = response.text.strip()
        raw = re.sub(r'^```json\s*', '', raw)
        raw = re.sub(r'```$', '', raw).strip()
        return json.loads(raw)
    
    except Exception as e:
        print(f"Gemini 2.5 SDK failed ({type(e).__name__}). Falling back to 2.0-flash via REST API...")
        # Fallback to direct REST API call for 2.0-flash to bypass SDK limitations and quota pools
        import requests
        url = f"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key={GEMINI_API_KEY}"
        payload = {
            "contents": [{
                "parts": [{"text": f"{system_context}\n\nPatient message: {user_message}"}]
            }]
        }
        try:
            res = requests.post(url, json=payload, headers={"Content-Type": "application/json"})
            if res.status_code == 200:
                data = res.json()
                raw = data['candidates'][0]['content']['parts'][0]['text'].strip()
                raw = re.sub(r'^```json\s*', '', raw)
                raw = re.sub(r'```$', '', raw).strip()
                return json.loads(raw)
            elif res.status_code == 429:
                return {
                    "intent": "error", "time_start": None, "time_end": None,
                    "reply": "⚠️ Google Gemini AI Quota Exceeded. You have used all 20 free requests for today on this API key. Please use a new API key or try again tomorrow."
                }
            else:
                return {
                    "intent": "error", "time_start": None, "time_end": None,
                    "reply": f"AI service temporarily unavailable. (Error: {res.status_code})"
                }
        except Exception as fallback_err:
            import traceback
            traceback.print_exc()
            return {
                "intent": "error", "time_start": None, "time_end": None,
                "reply": "Connection error. Please try again."
            }
    return {
        "intent": "error",
        "time_start": None,
        "time_end": None,
        "reply": f"I'm having trouble connecting right now. Error: {type(last_err).__name__}: {str(last_err)}"
    }
