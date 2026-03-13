import json
from channels.generic.websocket import AsyncWebsocketConsumer
from urllib.parse import parse_qs
from channels.db import database_sync_to_async

class NotificationConsumer(AsyncWebsocketConsumer):
    async def connect(self):
        query_string = parse_qs(self.scope['query_string'].decode())
        user_id = query_string.get('user_id', [None])[0]
        
        if user_id:
            self.room_group_name = f'user_{user_id}'
            await self.channel_layer.group_add(
                self.room_group_name,
                self.channel_name
            )
            await self.accept()
        else:
            await self.close()

    async def disconnect(self, close_code):
        if hasattr(self, 'room_group_name'):
            await self.channel_layer.group_discard(
                self.room_group_name,
                self.channel_name
            )

    async def notify(self, event):
        message = event['message']
        notification_type = event['notification_type']

        await self.send(text_data=json.dumps({
            'message': message,
            'type': notification_type
        }))

class CallConsumer(AsyncWebsocketConsumer):
    async def connect(self):
        self.room_name = self.scope['url_route']['kwargs']['room_name']
        self.room_group_name = f'call_{self.room_name}'

        await self.channel_layer.group_add(
            self.room_group_name,
            self.channel_name
        )
        await self.accept()

    async def disconnect(self, close_code):
        await self.channel_layer.group_discard(
            self.room_group_name,
            self.channel_name
        )

    async def receive(self, text_data):
        data = json.loads(text_data)
        
        if data.get('type') == 'chat':
            await self.save_message(data)
            
        await self.channel_layer.group_send(
            self.room_group_name,
            {
                'type': 'call_message',
                'data': data,
                'sender_channel_name': self.channel_name
            }
        )

    @database_sync_to_async
    def save_message(self, data):
        from .models import Consultation, Message
        try:
            consultation = Consultation.objects.get(id=self.room_name)
            role = data.get('sender')
            user = consultation.doctor if role == 'doctor' else consultation.patient
            
            Message.objects.create(
                consultation=consultation,
                sender=user,
                content=data.get('message')
            )
        except Consultation.DoesNotExist:
            pass

    async def call_message(self, event):
        data = event['data']
        if self.channel_name != event.get('sender_channel_name'):
            await self.send(text_data=json.dumps(data))
