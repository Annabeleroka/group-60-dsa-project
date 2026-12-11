# Group 60 DSA Project ticketing app

Local event ticketing project with a red and gold design.

## Start the app

1. Open this folder in Visual Studio Code.
2. Open Terminal → New Terminal.
3. Run:

```powershell
npm install
node accounts.js
node server.js
```

4. Open http://localhost:3000.

The first run of `node accounts.js` creates demo organizer, attendee, and staff accounts. It prints generated passwords in the terminal. Save them when they appear. Attendees can also sign up themselves.

Stop the server by clicking its terminal and pressing Ctrl+C.

## Run the automated tests

Open another terminal in this folder and run:

```powershell
npm test
```

The tests use temporary databases and do not use your `tickets.db` event data.

## Features

- Attendees can find events, book tickets, make mock payments, view QR tickets, join waitlists, receive in-app notifications, and request eligible refunds.
- Organizers can publish events with flyers, view sales summaries, manage ticket categories, and assign check-in staff.
- Staff can scan ticket QR images and check in attendees.
- The owner dashboard shows platform activity and customer support messages.
- Attendees can save a one-time recovery code for password resets.

## Demo and public launch

Payments are simulated. The app does not collect real money. Password recovery can send email through Brevo when `BREVO_API_KEY` and `EMAIL_FROM` are configured and Brevo has activated transactional sending. Do not use real card details.

This project is set up for a local demonstration. A public launch needs a real payment provider, secure email delivery for password recovery, HTTPS, and deployment configuration. Keep `tickets.db` and passwords private.

## Main files

- `server.js` starts the web app.
- `accounts.js` handles accounts and demo account setup.
- `dashboard.js` contains organizer and owner dashboards.
- `updates.js` handles recovery codes and in-app notifications.
- `support.js` handles issue reports and customer service chat.
- `mobile.css` contains mobile layout adjustments.
- `*.test.js` contains automated tests.
- `tickets.db` stores local app data.
## Put the demo online for free

This project includes a Render setup file named `render.yaml`.

1. Create a **private** GitHub repository for this app. Keep it separate from the class capstone repository.
2. Upload this app folder to that repository. Do not upload `tickets.db` or `node_modules`.
3. In Render, choose **New → Blueprint**, connect your app repository, and deploy it.
4. Render will give the app a public `onrender.com` link with HTTPS.
5. Open the service logs to see the demo organizer, attendee, and staff passwords generated when the app starts.

This is a free demonstration setup. Render's free service uses temporary storage, so events, accounts, and uploaded flyers can disappear when the service sleeps or restarts. Add a database or persistent storage before using it for real customers. The local database is excluded from GitHub.

Use `npm.cmd test` in Windows PowerShell to run the tests if PowerShell blocks `npm test`.
