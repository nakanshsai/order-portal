# Order portal

Retailers sign in with a one-time code or a password, find products by name, brand, category or code, type quantities and place the order. Each order is saved and emailed to you with the retailer, date and quantities.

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
| How retailers sign in: codes by email or SMS, passwords, the code email's wording | Settings, Retailer sign-in |
| Order numbers, largest quantity, order steps | Settings, Orders |
| How long people stay signed in | Settings, Staying signed in |
| One product's SAP SKU ID, name, brand, category (MC), pack size or MRP | Products, Edit |
| Many products at once | Products, Download products, then Import products |
| Which products can be ordered | Products, the switch beside each one, or tick several |
| A retailer's entity name, customer code, email, phone, username or password | Retailers, Edit |

## Product and retailer masters

Both can be filled from a list exported from SAP. Copy the rows with their headings, or save the sheet as CSV, and use **Import**. The columns can be in any order, and columns you leave out stay as they are. If any row has a problem, nothing is saved and the row is named.

| Master | Headings it understands | How a row finds what's already here |
| --- | --- | --- |
| Products | SAP SKU ID, Name, Brand, MC (or Category), Pack size, MRP, Unit, Active | By SKU code or SAP SKU ID, or by the same name if there's no SAP SKU ID yet |
| Retailers | Customer code, Entity name, Email, Phone, Address, Username, Password, Active | By username or customer code, or by the same name if there's no customer code yet |

The Products page lists what is still missing, such as MRP or SAP SKU ID. Past orders keep the pack size and MRP they were placed with.

Format long codes and phone numbers as Text in Excel before copying, or Excel shortens them. The import refuses shortened ones.

**Changing many SKU codes:** choose **Download products** and open the file in Excel or Google Sheets. Type each new code under **New SKU**, leave the old code where it is, then import the file. Past orders keep the code they were placed with.

## How retailers sign in

- **With a code.** They type their email address or phone number and get a 6-digit code. Codes by email start as soon as emails are being sent. Codes by SMS need an account with MSG91 (see [SETUP.md](SETUP.md)). Settings, **Test a sign-in code** checks that they arrive.
- **With a password,** and their username, email or phone number. You can switch this off once codes work. If no codes can be sent, passwords always work, so nobody is locked out.
- One owner can have several shops with the same email or phone. They choose the shop after signing in.
- Each code works once, for 10 minutes by default, and allows five tries.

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
