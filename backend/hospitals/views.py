from django.http import JsonResponse
from .models import Hospital

def hospital_list(request):
    """
    Returns a list of all hospitals in JSON format.
    Fields: id, name, latitude, longitude
    """
    hospitals = Hospital.objects.all().values('id', 'name', 'latitude', 'longitude')
    return JsonResponse(list(hospitals), safe=False)
