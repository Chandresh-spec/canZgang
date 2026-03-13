from datetime import datetime, timedelta
from django.db.models import Q
import pygeohash as pgh
from api.models import DoctorProfile, DoctorAvailability, Consultation, User

def get_geohash_prefix(lat: float, lon: float, precision: int = 4):
    """
    Generate a geohash prefix for a given coordinate.
    Precision 4 is approx 20km x 20km area.
    """
    return pgh.encode(lat, lon, precision=precision)

def find_nearby_doctors(lat: float, lon: float, precision: int = 4):
    """
    Find doctors within a rough bounding box using a geohash prefix match.
    Gradually expands the search area by reducing precision if no doctors are found nearby.
    """
    current_precision = precision
    while current_precision > 0:
        target_prefix = get_geohash_prefix(lat, lon, current_precision)
        doctors = DoctorProfile.objects.filter(geohash__startswith=target_prefix)
        if doctors.exists():
            return doctors
        current_precision -= 1
        
    # If all precision drops and still none found (very unlikely), just return any
    return DoctorProfile.objects.all()

def rank_doctors(doctors_qs, lat: float = None, lon: float = None):
    """
    Rank a queryset of DoctorProfile.
    The primary ranking is by rating descending. 
    If lat and lon are provided, we could implement a post-db distance sort,
    but we will rely simply on the composite index `['geohash', '-rating']` 
    since standard Django ORM doesn't easily sort by Haversine natively without PostGIS or extra annotations.
    """
    return doctors_qs.order_by('-rating')

def check_doctor_availability(doctor: User, requested_start: datetime, requested_end: datetime):
    """
    Check if a doctor is free at ANY POINT between requested_start and requested_end for a standard 30-minute slot.
    Returns the exact (start, end) datetime if free, otherwise None.
    """
    day_of_week = requested_start.weekday()
    
    # Get doctor's schedule for this day
    schedules = DoctorAvailability.objects.filter(doctor=doctor, day_of_week=day_of_week)
    if not schedules.exists():
        return None

    # We want to find a 30-minute slot within [requested_start, requested_end]
    # that also falls within the doctor's [schedule.start_time, schedule.end_time]
    
    from django.utils import timezone
    tz = timezone.get_current_timezone()

    for schedule in schedules:
        # Define working bounds for today
        work_start = timezone.make_aware(datetime.combine(requested_start.date(), schedule.start_time), tz)
        work_end = timezone.make_aware(datetime.combine(requested_start.date(), schedule.end_time), tz)

        # The slot we are checking starts at the max of (requested query start, work start)
        current_check = max(requested_start, work_start)
        
        while current_check + timedelta(minutes=schedule.slot_duration) <= min(requested_end, work_end):
            slot_end = current_check + timedelta(minutes=schedule.slot_duration)
            
            # Check for overlapping consultations
            conflict = Consultation.objects.filter(
                doctor=doctor,
                requested_time__gte=current_check - timedelta(minutes=schedule.slot_duration - 1),
                requested_time__lt=slot_end
            ).exclude(status__in=['rejected', 'completed', 'cancelled']).exists()

            if not conflict:
                return (current_check, slot_end)
            
            # Move to next slot
            current_check += timedelta(minutes=schedule.slot_duration)

    return None

def auto_book_consultation(patient: User, lat: float, lon: float, preferred_start: datetime, preferred_end: datetime):
    """
    Full automated AI booking flow:
    1. Get patient location and find nearby doctors (expanding radius if needed)
    2. Rank them by rating
    3. Iterate to find the first one with a free 30-min slot in the bounds
    4. Create the appointment automatically
    """
    nearby_doctors = rank_doctors(find_nearby_doctors(lat, lon))

    if not nearby_doctors.exists():
        return {"success": False, "message": "No doctors found in your area."}

    best_doctor = None
    booked_start = None
    
    for profile in nearby_doctors:
        available_slot = check_doctor_availability(profile.user, preferred_start, preferred_end)
        if available_slot:
            best_doctor = profile.user
            booked_start = available_slot[0]
            break

    if not best_doctor:
        return {"success": False, "message": "No nearby doctors are available around the requested time."}

    try:
        consultation = Consultation.objects.create(
            patient=patient,
            doctor=best_doctor,
            requested_time=booked_start,
            status='accepted', # AI auto-accepts
            booking_source='ai'
        )
        time_str = booked_start.strftime("%I:%M %p")
        return {
            "success": True, 
            "message": f"Successfully booked appointment with Dr. {best_doctor.get_full_name()} at {time_str}.",
            "consultation_id": consultation.id
        }
    except Exception as e:
        return {"success": False, "message": f"Booking failed due to conflict: {str(e)}"}
