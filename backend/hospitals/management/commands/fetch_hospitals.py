import json
import urllib.request
from django.core.management.base import BaseCommand
from hospitals.models import Hospital

class Command(BaseCommand):
    help = 'Fetches hospitals from OpenStreetMap using the Overpass API and saves them to the database'

    def handle(self, *args, **kwargs):
        self.stdout.write("Fetching hospitals from Overpass API...")

        query = """
        [out:json];
        (
          node["amenity"="hospital"](12.8,74.7,13.3,75.3);
          node["amenity"="clinic"](12.8,74.7,13.3,75.3);
          node["amenity"="doctors"](12.8,74.7,13.3,75.3);
        );
        out;
        """
        
        url = "http://overpass-api.de/api/interpreter"
        data = query.encode('utf-8')
        
        req = urllib.request.Request(url, data=data)
        
        try:
            with urllib.request.urlopen(req) as response:
                result = json.loads(response.read().decode('utf-8'))
                
                elements = result.get('elements', [])
                count = 0
                
                for node in elements:
                    lat = node.get('lat')
                    lon = node.get('lon')
                    tags = node.get('tags', {})
                    name = tags.get('name')
                    
                    if name and lat and lon:
                        hospital, created = Hospital.objects.get_or_create(
                            name=name,
                            defaults={'latitude': lat, 'longitude': lon}
                        )
                        if created:
                            count += 1
                
                self.stdout.write(self.style.SUCCESS(f'Successfully imported {count} new hospitals. Total found: {len(elements)}'))

        except Exception as e:
            self.stdout.write(self.style.ERROR(f'Failed to fetch or save hospitals: {str(e)}'))
