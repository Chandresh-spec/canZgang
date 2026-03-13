// hospitals.js - Offline Nearest Hospital Finder

const DB_NAME = 'TelehealthDB';
const DB_VERSION = 1;
const STORE_NAME = 'hospitals';

let db;

// 1. Initialize IndexedDB
function initDB() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);

        request.onerror = (event) => {
            console.error("IndexedDB error:", event.target.error);
            reject(event.target.error);
        };

        request.onsuccess = (event) => {
            db = event.target.result;
            resolve(db);
        };

        request.onupgradeneeded = (event) => {
            db = event.target.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                db.createObjectStore(STORE_NAME, { keyPath: 'id' });
            }
        };
    });
}

// 2. Fetch from API and Store Offline
async function syncHospitals() {
    try {
        // We use the global API_URL defined in app.js
        const response = await fetch(`${API_URL}/hospitals/`, {
            headers: typeof NGROK_HEADER !== 'undefined' ? NGROK_HEADER : {}
        });
        if (!response.ok) throw new Error("Failed to fetch hospitals");
        
        const hospitals = await response.json();
        
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        
        // Clear old ones and add new ones
        store.clear();
        hospitals.forEach(h => store.add(h));
        
        return new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve(hospitals.length);
            tx.onerror = () => reject(tx.error);
        });
    } catch (e) {
        console.warn("Could not sync hospitals from server (might involve offline). Using cached data if any.", e);
        return false;
    }
}

// 3. Get All Offline Hospitals
function getOfflineHospitals() {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const request = store.getAll();
        
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

// 4. Haversine Formula
function calculateDistance(lat1, lon1, lat2, lon2) {
    const R = 6371; // Earth radius in km
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = 
        Math.sin(dLat/2) * Math.sin(dLat/2) +
        Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * 
        Math.sin(dLon/2) * Math.sin(dLon/2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    return R * c; // Distance in km
}

// 5. Open Navigation function
window.openHospitalNavigation = (lat, lon) => {
    const url = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}`;
    window.open(url, "_blank");
};

// 6. Main trigger function (called from UI)
window.findNearestHospital = async () => {
    const resultDiv = document.getElementById('hospital-result');
    resultDiv.innerHTML = '<div class="item-subtitle">Requesting location...</div>';
    
    if (!navigator.geolocation) {
        resultDiv.innerHTML = '<div class="item-subtitle" style="color:var(--danger)">Geolocation is not supported by your browser.</div>';
        return;
    }

    // Try syncing silently first
    await syncHospitals();

    navigator.geolocation.getCurrentPosition(async (position) => {
        const userLat = position.coords.latitude;
        const userLon = position.coords.longitude;
        
        try {
            const hospitals = await getOfflineHospitals();
            
            if (hospitals.length === 0) {
                resultDiv.innerHTML = '<div class="item-subtitle" style="color:var(--danger)">No hospitals found in offline database. Please connect to internet to sync.</div>';
                return;
            }

            let nearest = null;
            let minDistance = Infinity;

            hospitals.forEach(h => {
                const dist = calculateDistance(userLat, userLon, h.latitude, h.longitude);
                if (dist < minDistance) {
                    minDistance = dist;
                    nearest = h;
                }
            });

            if (nearest) {
                let html = `
                    <div style="background: rgba(255,255,255,0.05); padding: 15px; border-radius: 8px; border-left: 4px solid var(--success, #22c55e); margin-top: 10px;">
                        <h4 style="margin: 0 0 5px 0;">🏥 ${nearest.name}</h4>
                        <p style="margin: 0 0 5px 0; color: var(--text-secondary, #aaa); font-size: 0.9rem;">
                            Distance: <strong>${minDistance.toFixed(2)} km</strong>
                        </p>
                        <p style="margin: 0 0 10px 0; font-size: 0.8rem; color: #888;">
                            Coordinates: ${nearest.latitude.toFixed(4)}, ${nearest.longitude.toFixed(4)}
                        </p>
                        <button class="btn-primary" onclick="openHospitalNavigation(${nearest.latitude}, ${nearest.longitude})" style="background: linear-gradient(135deg, #3b82f6, #2563eb); border: none;">
                            📍 Open Navigation
                        </button>`;
                
                if (!navigator.onLine) {
                    html += `
                        <p style="margin: 10px 0 0 0; font-size: 0.8rem; color: var(--warning, #f59e0b);">
                            ⚠️ Offline mode: Hospital information available. Navigation requires internet connection.
                        </p>`;
                }
                
                html += `</div>`;
                resultDiv.innerHTML = html;
            }

        } catch (e) {
            resultDiv.innerHTML = `<div class="item-subtitle" style="color:var(--danger)">Offline database error: ${e.message}</div>`;
        }
    }, (error) => {
        resultDiv.innerHTML = `<div class="item-subtitle" style="color:var(--danger)">Location access denied. Please allow location to find nearest hospital.</div>`;
    });
};

// Auto-init DB on load
document.addEventListener('DOMContentLoaded', () => {
    initDB().then(() => {
        console.log("Offline Hospital DB initialized");
        // We sync when they actually request it, but we *could* sync here too
    }).catch(e => console.error("Failed to init hospital DB", e));
});
