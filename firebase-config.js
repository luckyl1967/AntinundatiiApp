// COMPLETEAZA valorile dintre ghilimele, apoi salveaza.
// Firebase Console -> Project settings -> General -> Your apps -> Config
// Cat timp apiKey este gol (""), aplicatia porneste in MOD DEMO.
export const FIREBASE_CONFIG = {
  apiKey: "",        // aceeasi cu FB_API_KEY din secrets.h (gateway)
  authDomain: "",    // ex. proiect.firebaseapp.com
  databaseURL: "",   // aceeasi cu FB_DB_URL din secrets.h (gateway)
  projectId: "",     // ex. proiect
  appId: ""          // ex. 1:123456:web:abcdef
};

// Numarul de zone afisate in aplicatie (1..N). Nu sterge linia.
export const ZONE_COUNT = 6;
