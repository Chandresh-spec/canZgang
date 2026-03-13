import math
from rest_framework import generics, viewsets, status
from rest_framework.decorators import action
from rest_framework.response import Response
from rest_framework.permissions import IsAuthenticated, AllowAny
from django.contrib.auth import get_user_model
from channels.layers import get_channel_layer
from asgiref.sync import async_to_sync
from django.db.models import Count
from django.core.files.base import ContentFile
import io
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import letter

from .models import DoctorProfile, Consultation, Message, Review
from .serializers import UserSerializer, DoctorProfileSerializer, ConsultationSerializer, MessageSerializer, ReviewSerializer
from .ai_chat import parse_booking_intent
from .services.booking_automation import auto_book_consultation

User = get_user_model()

# Haversine formula for distance (returns km)
def haversine(lat1, lon1, lat2, lon2):
    R = 6371  
    dlat = math.radians(lat2 - lat1)
    dlon = math.radians(lon2 - lon1)
    a = math.sin(dlat / 2) * math.sin(dlat / 2) + \
        math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * \
        math.sin(dlon / 2) * math.sin(dlon / 2)
    c = 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))
    return R * c

class RegisterView(generics.CreateAPIView):
    queryset = User.objects.all()
    permission_classes = (AllowAny,)
    serializer_class = UserSerializer

class CurrentUserView(generics.RetrieveAPIView):
    serializer_class = UserSerializer
    permission_classes = (IsAuthenticated,)

    def get_object(self):
        return self.request.user

class DoctorListView(generics.ListAPIView):
    permission_classes = (IsAuthenticated,)
    serializer_class = DoctorProfileSerializer

    def get_queryset(self):
        queryset = DoctorProfile.objects.all()
        lat = self.request.query_params.get('lat')
        lng = self.request.query_params.get('lng')

        if lat and lng:
            try:
                lat = float(lat)
                lng = float(lng)
                doctors = list(queryset)
                for doctor in doctors:
                    if doctor.latitude and doctor.longitude:
                        doctor.distance = haversine(lat, lng, doctor.latitude, doctor.longitude)
                    else:
                        doctor.distance = None
                doctors.sort(key=lambda x: getattr(x, 'distance', None) or float('inf'))
                return doctors
            except ValueError:
                pass
        return queryset

def send_notification(user_id, message, type='info'):
    channel_layer = get_channel_layer()
    async_to_sync(channel_layer.group_send)(
        f"user_{user_id}",
        {
            "type": "notify",
            "message": message,
            "notification_type": type
        }
    )

class ConsultationViewSet(viewsets.ModelViewSet):
    serializer_class = ConsultationSerializer
    permission_classes = (IsAuthenticated,)

    def get_queryset(self):
        user = self.request.user
        if user.role == 'doctor':
            return Consultation.objects.filter(doctor=user).order_by('-requested_time')
        return Consultation.objects.filter(patient=user).order_by('-requested_time')

    def perform_create(self, serializer):
        consultation = serializer.save(patient=self.request.user)
        # Notify doctor
        send_notification(
            consultation.doctor.id,
            f"New consultation requested by {self.request.user.get_full_name() or self.request.user.username} for {consultation.requested_time}",
            'request'
        )

    @action(detail=True, methods=['post'], url_path='accept')
    def accept(self, request, pk=None):
        consultation = self.get_object()
        if request.user != consultation.doctor:
            return Response({"error": "Unauthorized"}, status=status.HTTP_403_FORBIDDEN)
        
        consultation.status = 'accepted'
        consultation.save()
        
        # Notify patient
        send_notification(
            consultation.patient.id,
            f"Your consultation with Dr. {request.user.get_full_name() or request.user.username} has been accepted.",
            'accepted'
        )
        return Response({'status': 'Consultation accepted'})

    @action(detail=True, methods=['post'], url_path='reject')
    def reject(self, request, pk=None):
        consultation = self.get_object()
        if request.user != consultation.doctor:
            return Response({"error": "Unauthorized"}, status=status.HTTP_403_FORBIDDEN)
        
        consultation.status = 'rejected'
        consultation.save()
        
        # Notify patient
        send_notification(
            consultation.patient.id,
            f"Your consultation with Dr. {request.user.get_full_name() or request.user.username} was rejected.",
            'rejected'
        )
        return Response({'status': 'Consultation rejected'})

    @action(detail=True, methods=['post'], url_path='start_call')
    def start_call(self, request, pk=None):
        consultation = self.get_object()
        
        # Only allow accepted consultations
        if consultation.status != 'accepted':
            return Response({"error": "Consultation must be accepted first"}, status=status.HTTP_400_BAD_REQUEST)
            
        is_doctor = request.user == consultation.doctor
        is_patient = request.user == consultation.patient
        
        if not (is_doctor or is_patient):
            return Response({"error": "Unauthorized"}, status=status.HTTP_403_FORBIDDEN)
            
        other_user_id = consultation.patient.id if is_doctor else consultation.doctor.id
        caller_name = f"Dr. {request.user.get_full_name() or request.user.username}" if is_doctor else request.user.get_full_name() or request.user.username
        
        send_notification(
            other_user_id,
            'call_incoming'
        )
        return Response({'status': 'Call notification sent'})

    @action(detail=True, methods=['get'], url_path='messages')
    def get_messages(self, request, pk=None):
        consultation = self.get_object()
        
        # Only allow participants
        if request.user != consultation.doctor and request.user != consultation.patient:
            return Response({"error": "Unauthorized"}, status=status.HTTP_403_FORBIDDEN)
            
        messages = consultation.messages.order_by('timestamp')
        serializer = MessageSerializer(messages, many=True)
        return Response(serializer.data)

    @action(detail=True, methods=['post'], url_path='upload-transcript')
    def upload_transcript(self, request, pk=None):
        consultation = self.get_object()
        transcript_text = request.data.get('transcript', '')
        
        if not transcript_text:
            return Response({"error": "No transcript provided"}, status=status.HTTP_400_BAD_REQUEST)
        
        # Only Doctor uploads it ideally, or verify participants
        if request.user != consultation.doctor and request.user != consultation.patient:
             return Response({"error": "Unauthorized"}, status=status.HTTP_403_FORBIDDEN)
             
        # Generate PDF in memory
        buffer = io.BytesIO()
        p = canvas.Canvas(buffer, pagesize=letter)
        p.setFont("Helvetica-Bold", 16)
        p.drawString(50, 750, f"Consultation Transcript")
        
        p.setFont("Helvetica", 12)
        p.drawString(50, 720, f"Doctor: {consultation.doctor.get_full_name() or consultation.doctor.username}")
        p.drawString(50, 700, f"Patient: {consultation.patient.get_full_name() or consultation.patient.username}")
        
        p.drawString(50, 640, "Transcript:")
        
        textobject = p.beginText(50, 620)
        import textwrap
        for line in textwrap.wrap(transcript_text, width=80):
            textobject.textLine(line)
        p.drawText(textobject)
        
        p.showPage()
        p.save()
        
        pdf_name = f"transcript_{consultation.id}.pdf"
        consultation.transcript_pdf.save(pdf_name, ContentFile(buffer.getvalue()))
        consultation.save()
        
        return Response({"status": "Transcript saved successfully", "url": consultation.transcript_pdf.url})

class ReviewListCreateView(generics.ListCreateAPIView):

    serializer_class = ReviewSerializer
    permission_classes = (IsAuthenticated,)

    def get_queryset(self):
        doctor_id = self.kwargs['doctor_id']
        return Review.objects.filter(doctor_id=doctor_id)

    def perform_create(self, serializer):
        doctor_id = self.kwargs['doctor_id']
        doctor_user = User.objects.get(id=doctor_id, role='doctor')
        review = serializer.save(patient=self.request.user, doctor=doctor_user)
        
        # Update doctor's average rating
        from django.db.models import Avg
        avg = Review.objects.filter(doctor=doctor_user).aggregate(Avg('rating'))['rating__avg']
        doctor_user.doctor_profile.rating = round(avg, 1)
        doctor_user.doctor_profile.save()


class ChatbotAPIView(generics.GenericAPIView):
    """
    POST /api/chat/
    Body: { "message": "Book nearest doctor at 10 AM", "lat": 12.91, "lon": 74.85 }
    """
    permission_classes = (IsAuthenticated,)

    def post(self, request, *args, **kwargs):
        message = request.data.get('message', '').strip()
        lat = request.data.get('lat')
        lon = request.data.get('lon')

        if not message:
            return Response({'reply': 'Please type a message.'}, status=status.HTTP_400_BAD_REQUEST)

        # Parse intent using Gemini
        parsed = parse_booking_intent(message, patient_lat=lat, patient_lon=lon)
        intent = parsed.get('intent', 'other')
        reply = parsed.get('reply', 'I am here to help!')

        if intent == 'book' and lat and lon:
            time_start_str = parsed.get('time_start')
            time_end_str = parsed.get('time_end')

            try:
                from datetime import datetime, timedelta
                from django.utils import timezone

                # Default to looking for the next available slot within the next 3 days
                if not time_start_str or not time_end_str:
                    now = timezone.now()
                    start_dt = now.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
                    end_dt = start_dt + timedelta(days=3) # Look within the next 3 days
                else:
                    start_dt = datetime.fromisoformat(time_start_str)
                    end_dt = datetime.fromisoformat(time_end_str)
                    
                    # Ensure they are timezone aware to avoid TypeError during comparison
                    if timezone.is_naive(start_dt):
                        start_dt = timezone.make_aware(start_dt)
                    if timezone.is_naive(end_dt):
                        end_dt = timezone.make_aware(end_dt)

                result = auto_book_consultation(
                    patient=request.user,
                    lat=float(lat),
                    lon=float(lon),
                    preferred_start=start_dt,
                    preferred_end=end_dt
                )

                if result.get('success'):
                    reply = f"✅ {result['message']} Your appointment is confirmed!"
                else:
                    reply = f"❌ {result['message']} Would you like to try a different time?"

            except (ValueError, TypeError) as e:
                reply = f"I understood you want to book, but had trouble with the time. Could you be more specific? (e.g. 'Book a doctor for today at 3 PM')"

        return Response({'reply': reply, 'intent': intent})
