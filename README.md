# Order portal

Retailers sign in, type quantities next to your products and place the order. Each order is saved and emailed to you with the retailer, date and quantities.

- Retailers use the main page, `/`
- You manage everything else at `/admin`

## Run it on this computer

You need Node.js 22.9 or newer.

1. `npm install`
2. `npm start`
3. Open http://localhost:3000/admin and choose your admin password

## Where to change things

Everything in this table is in the admin area, and changes apply straight away.

| To change | Go to |
| --- | --- |
| Admin password | Settings, Admin password |
| Business name, sign-in message, time zone | Settings, Business |
| Where orders are emailed, who they come from, the email key | Settings, Sending email |
| Email subjects and message | Settings, Email wording |
| Order numbers, largest quantity, order steps | Settings, Orders |
| How long people stay signed in | Settings, Staying signed in |
| One product's SKU code, name, category or unit | Products, Edit |
| Many products at once | Products, Download products, then Import products |
| Which products can be ordered | Products, the switch beside each one, or tick several |
| A retailer's name, username, password or contact details | Retailers, Edit |

**Changing many SKU codes:** choose **Download products** and open the file in Excel or Google Sheets. Type each new code under **New SKU**, leave the old code where it is, then import the file. Past orders keep the code they were placed with.

**Passwords** are stored scrambled, so nobody can look one up, but you can set a new one at any time.

**Forgotten admin password:** run `npm run reset-admin`, then open `/admin` to choose a new one. Nothing else changes.

**The look** follows BrandBridge KIT-v1.8. These are files, not settings:

- Colours, sizes and typefaces: `public/css/brandbridge-kit.css`, copied unchanged from the kit.
- Logo and browser icon: `public/brand`. To change the logo, replace `logo.png` (page header) and `logo-full.png` (sign-in, with the tagline).
- Emails repeat a few of the kit's colours in `server/email.js`, because email apps don't read stylesheets.

## Emails

Each order sends one email to you, and a copy to the retailer if they have an email address. Replying to yours reaches the retailer, and replying to theirs reaches you.

While sending is off, the Emails page shows what each email would say. To turn it on, use either:

- **Resend**, which works on every host. Follow step 1 in [SETUP.md](SETUP.md).
- **Your own mailbox (SMTP).** Google accounts need an App Password. Render's free plan blocks this, so use Resend there.

If an email fails, the order is still saved. The admin area shows a warning, the portal retries for three days, and you can open the order and press **Send email**.

## Put it online

Follow [SETUP.md](SETUP.md).

The only things kept outside the portal are the database's address and token (`DATABASE_URL` and `DATABASE_AUTH_TOKEN`), because the portal needs them before it can read anything else. The database holds your email key, so keep its token and any backup private.

## Tests

`npm test` runs the portal against temporary databases and a local mail server. It never sends real email.
