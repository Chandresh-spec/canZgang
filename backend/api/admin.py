from django.contrib import admin
from .models import User, DoctorProfile, Consultation, PatientProfile, Review,DoctorAvailability
# Register your models here.

admin.site.register(User)
admin.site.register(DoctorProfile)
admin.site.register(Consultation)
admin.site.register(PatientProfile)
admin.site.register(Review)
admin.site.register(DoctorAvailability)