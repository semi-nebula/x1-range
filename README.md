# X1 Range Log

A private, installable PWA for logging the Komaki X1's dashboard odometer and charging sessions. It uses a realistic 50–60 km model instead of the advertised range.

## Run locally

```bash
python3 -m http.server 8080 --bind 0.0.0.0
```

Open `http://localhost:8080`.

## Main features

- Full and partial charge logging
- Permanent odometer updates (no phone needed on each ride)
- Safe and best-case remaining-range estimates
- Charge-vs-kilometres graph
- Charge interval history
- Trip feasibility checker with reserve
- Charging-time guidance for a planned trip
- Practical-range calibration from real full-charge cycles
- Entry editing, deletion, and one-tap undo
- Offline/local-first operation
- JSON backup/restore and CSV export for Excel
- Private real-time Firebase sync using Authentication and a live Firestore listener
- Installable PWA

## Firebase cloud sync

The `komaki-battery` Firebase project configuration is bundled into the app and is not displayed in the finished interface. Email/Password and Google Authentication must be enabled, and the Firestore database must already have its private account rules published.

Once signed in, changes upload automatically and a live Firestore listener applies updates from other devices without a manual sync button or repeated startup confirmation prompts.

## PWA preparation

The project includes:

- Web app manifest with standalone display metadata
- 192 px and 512 px install icons
- Android/Chrome install prompt support
- iPhone Add to Home Screen guidance
- Offline application-shell cache
- Update-safe service worker and Firebase Hosting cache headers
- Home-screen shortcuts for logging a charge and updating the odometer
- Sign-in-first onboarding with Google, email or Skip for now
- Existing cloud data loads before scooter setup is requested
- Configurable low-range warning (10 km by default)
- Optional PWA/device notification when safe range drops below the threshold
- Adjustable persistent charging timer with completion alerts
- Native Android notification integration when packaged with Capacitor
- Persistent System, Light and Dark themes
- Tap-outside dismissal for all non-required dialogs

Installation requires the deployed HTTPS Firebase Hosting URL; opening `index.html` as a local file is not sufficient.

## Deploy permanently with Firebase Hosting

The included `firebase.json` is ready for this static PWA. From this folder:

```bash
npm install -g firebase-tools
firebase login
firebase deploy --only hosting
```

Firebase will provide permanent `PROJECT_ID.web.app` and `PROJECT_ID.firebaseapp.com` addresses.

## Estimation model

The app computes two models in parallel:

- Safe: 50 km per full charge
- Best case: 60 km per full charge

Both can be changed in Settings. Full charge events reset the estimate to 100%. Partial charges accept either estimated percentage added or charging duration. Partial-charge estimates are inherently approximate without BMS data.
