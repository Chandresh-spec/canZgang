from rest_framework import serializers
from .models import User, PatientProfile, DoctorProfile, Consultation, Message, Review

class UserSerializer(serializers.ModelSerializer):
    class Meta:
        model = User
        fields = ('id', 'username', 'email', 'first_name', 'last_name', 'role', 'password')
        extra_kwargs = {'password': {'write_only': True}}

    def create(self, validated_data):
        user = User.objects.create_user(**validated_data)
        if user.role == 'patient':
            PatientProfile.objects.create(user=user)
        elif user.role == 'doctor':
            DoctorProfile.objects.create(user=user)
        return user

class DoctorProfileSerializer(serializers.ModelSerializer):
    user = UserSerializer(read_only=True)
    distance = serializers.FloatField(read_only=True, required=False, allow_null=True) # Used for search distance computation
    
    class Meta:
        model = DoctorProfile
        fields = '__all__'

class PatientProfileSerializer(serializers.ModelSerializer):
    user = UserSerializer(read_only=True)
    
    class Meta:
        model = PatientProfile
        fields = '__all__'

class ConsultationSerializer(serializers.ModelSerializer):
    patient = UserSerializer(read_only=True)
    doctor = UserSerializer(read_only=True)
    doctor_id = serializers.PrimaryKeyRelatedField(
        queryset=User.objects.filter(role='doctor'), source='doctor', write_only=True
    )
    # Patient ID comes from request.user, but we can accept it if needed.
    
    class Meta:
        model = Consultation
        fields = '__all__'
        read_only_fields = ('patient', 'status') # Status is updated via a different endpoint or field update

class MessageSerializer(serializers.ModelSerializer):
    sender = UserSerializer(read_only=True)
    sender_role = serializers.CharField(source='sender.role', read_only=True)

    class Meta:
        model = Message
        fields = ['id', 'consultation', 'sender', 'sender_role', 'content', 'timestamp']
        read_only_fields = ['timestamp']

class ReviewSerializer(serializers.ModelSerializer):
    patient = UserSerializer(read_only=True)
    doctor_id = serializers.PrimaryKeyRelatedField(
        queryset=User.objects.filter(role='doctor'), source='doctor', write_only=True
    )

    class Meta:
        model = Review
        fields = ['id', 'patient', 'doctor_id', 'rating', 'comment', 'created_at']
        read_only_fields = ['patient', 'created_at']

