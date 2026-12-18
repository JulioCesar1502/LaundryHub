# LaundryHub

A mobile-first web app that makes doing laundry in the dorms easier and more organized.
Students check which washers and dryers are free, join a waitlist, and get notified when
their laundry is done or when it's their turn.

Built for the boarding dorms at Priory, where I'm a student.

<p>
  <img src="apresentacao/img/01-home.png" width="250" alt="Machines at a glance">
  <img src="apresentacao/img/03-detalhe-fila.png" width="250" alt="Machine details and waitlist">
  <img src="apresentacao/img/02-minha-roupa-pico.png" width="250" alt="My laundry and busy times">
</p>

<sub>Screenshots use demo data.</sub>

## Features

- Live machine status (washers and dryers) with animated machine art and cycle countdowns
- Waitlist per machine with a 15-minute turn for whoever is next
- Push notifications, even with the app closed: laundry done, your turn, 5-minute warning, nudges
- "Let them know it's free" nudges, machine notes, and a dryer picker after a wash
- Busy-times chart to find the best time to do laundry
- QR codes on each machine that open it directly in the app
- Admin tools: dorm-scoped leaders, machine management, activity log with alerts for line cuts
- Installable PWA with light and dark themes

## Tech

- Plain HTML, CSS and JavaScript (no framework)
- Firebase Authentication, Cloud Firestore and App Check (reCAPTCHA Enterprise)
- Firestore security rules enforce the app logic server-side (`firestore.rules`)
- Netlify hosting and Netlify Functions for web push (`netlify/`)

## Deploy

```sh
npm install
sh deploy.sh
```

Server secrets (Firebase service account, VAPID keys) live only in Netlify environment
variables and are never committed.
