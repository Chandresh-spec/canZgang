from django.contrib.auth.models import AbstractUser
from django.db import models

class User(AbstractUser):
    ROLE_CHOICES = (
        ('patient', 'Patient'),
        ('doctor', 'Doctor'),
    )
    role = models.CharField(max_length=10, choices=ROLE_CHOICES, default='patient')

class PatientProfile(models.Model):
    user = models.OneToOneField(User, on_delete=models.CASCADE, related_name='patient_profile')
    phone = models.CharField(max_length=20, blank=True)

    def __str__(self):
        return f"{self.user.username}'s Patient Profile"

class DoctorProfile(models.Model):
    user = models.OneToOneField(User, on_delete=models.CASCADE, related_name='doctor_profile')
    specialization = models.CharField(max_length=100)
    experience = models.IntegerField(default=0)
    rating = models.FloatField(default=0.0)
    is_online = models.BooleanField(default=False)
    latitude = models.FloatField(null=True, blank=True)
    longitude = models.FloatField(null=True, blank=True)
    geohash = models.CharField(max_length=12, blank=True, null=True, db_index=True)

    class Meta:
        indexes = [
            models.Index(fields=['geohash', '-rating']),
        ]

    def update_rating(self):
        reviews = self.user.received_reviews.all()
        if reviews.exists():
            avg = sum([r.rating for r in reviews]) / reviews.count()
            self.rating = round(avg, 1)
            self.save()

    def __str__(self):
        return f"Dr. {self.user.get_full_name()} - {self.specialization}"

class DoctorAvailability(models.Model):
    DAY_CHOICES = [
        (0, 'Monday'),
        (1, 'Tuesday'),
        (2, 'Wednesday'),
        (3, 'Thursday'),
        (4, 'Friday'),
        (5, 'Saturday'),
        (6, 'Sunday'),
    ]
    doctor = models.ForeignKey(User, on_delete=models.CASCADE, related_name='availabilities')
    day_of_week = models.IntegerField(choices=DAY_CHOICES)
    start_time = models.TimeField()
    end_time = models.TimeField()
    slot_duration = models.IntegerField(default=30, help_text="Duration in minutes")

    class Meta:
        unique_together = ('doctor', 'day_of_week', 'start_time')
        ordering = ['day_of_week', 'start_time']

    def __str__(self):
        return f"{self.doctor.username} on {self.get_day_of_week_display()} ({self.start_time} - {self.end_time})"

class Consultation(models.Model):
    STATUS_CHOICES = (
        ('requested', 'Requested'),
        ('accepted', 'Accepted'),
        ('rejected', 'Rejected'),
        ('completed', 'Completed'),
    )
    SOURCE_CHOICES = (
        ('manual', 'Manual Booking'),
        ('ai', 'AI Auto Booking'),
    )
    patient = models.ForeignKey(User, on_delete=models.CASCADE, related_name='patient_consultations')
    doctor = models.ForeignKey(User, on_delete=models.CASCADE, related_name='doctor_consultations')
    requested_time = models.DateTimeField()
    status = models.CharField(max_length=15, choices=STATUS_CHOICES, default='requested')
    booking_source = models.CharField(max_length=10, choices=SOURCE_CHOICES, default='manual')
    transcript_pdf = models.FileField(upload_to='transcripts/', null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['doctor', 'requested_time'], name='unique_doctor_booking_time')
        ]

    def __str__(self):
        return f"Consultation {self.id}: {self.patient.username} -> Dr. {self.doctor.username} at {self.requested_time}"

class Message(models.Model):
    consultation = models.ForeignKey(Consultation, on_delete=models.CASCADE, related_name='messages')
    sender = models.ForeignKey(User, on_delete=models.CASCADE, related_name='sent_messages')
    content = models.TextField()
    timestamp = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        return f"Msg {self.id} from {self.sender.username} in Consult {self.consultation.id}"

class Review(models.Model):
    patient = models.ForeignKey(User, on_delete=models.CASCADE, related_name='given_reviews')
    doctor = models.ForeignKey(User, on_delete=models.CASCADE, related_name='received_reviews')
    rating = models.IntegerField(choices=[(i, str(i)) for i in range(1, 6)])
    comment = models.TextField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        unique_together = ('patient', 'doctor')
        ordering = ['-created_at']

    def save(self, *args, **kwargs):
        super().save(*args, **kwargs)
        # Automatically update doctor's profile rating score when a review is saved
        if hasattr(self.doctor, 'doctor_profile'):
            self.doctor.doctor_profile.update_rating()

    def __str__(self):
        return f"Review by {self.patient.username} for Dr. {self.doctor.username} - {self.rating}★"
