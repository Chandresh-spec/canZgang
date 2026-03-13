import os
import django

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "telehealth_backend.settings")
django.setup()

from api.models import User, DoctorProfile, DoctorAvailability
from api.services.booking_automation import get_geohash_prefix, find_nearby_doctors

coords = (12.9141, 74.8560)
geohash = get_geohash_prefix(*coords)

print(f"Generated Mangaluru Geohash: {geohash}")

doc = DoctorProfile.objects.first()
if doc:
    doc.latitude = coords[0]
    doc.longitude = coords[1]
    doc.geohash = geohash
    doc.rating = 4.8
    doc.save()
    print(f"Updated Doc: Dr. {doc.user.username} with Geohash {doc.geohash}")

    obj, created = DoctorAvailability.objects.get_or_create(
        doctor=doc.user,
        day_of_week=0,
        start_time="09:00:00",
        end_time="17:00:00",
        slot_duration=30
    )
    print("Added Availability")

    nearby = find_nearby_doctors(*coords)
    print(f"Nearby Search returned: {[d.user.username for d in nearby]}")
else:
    print("No doctors in DB to test.")
