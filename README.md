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
| The help phone and email shown on the sign-in page and on problem screens | Settings, Business |
| Where orders are emailed, who they come from, the email key | Settings, Sending email |
| Email subjects and message | Settings, Email wording |
| How retailers sign in: codes by email or SMS, passwords, the code email's wording | Settings, Retailer sign-in |
| Order numbers, largest quantity, order steps | Settings, Orders |
| The cut-off time, delivery days, and what happens after the cut-off | Settings, Delivery and cut-off |
| Logins for the sales team and the warehouse | Settings, Team |
| The fixed columns of the SAP file, its PO number, and the list of plants | Settings, SAP file |
| Which MCs are focused, and the codes for the Nilgiris file | Settings, Focused MCs and the Nilgiris file |
| Which SO looks after which store | Retailers, Store and SO |
| How long people stay signed in | Settings, Staying signed in |
| One product's SAP SKU ID, name, brand, category (MC), pack size or MRP | Products, Edit |
| Many products at once | Products, Download products, then Import products |
| Which products can be ordered | Products, the switch beside each one, or tick several |
| A retailer's entity name, SAP ship-to party, sold-to party, plant, Nilgiris plant, store type, SO name, SFA store code, own cut-off, email, phone, username or password | Retailers, Edit |

## Product and retailer masters

Both can be filled from a list exported from SAP. Copy the rows with their headings, or save the sheet as CSV, and use **Import**. The columns can be in any order, and columns you leave out and empty cells stay as they are. To clear something, edit it in the portal. If any row has a problem, nothing is saved and the row is named.

| Master | Headings it understands | How a row finds what's already here |
| --- | --- | --- |
| Products | SAP SKU ID (or Article), SKU, Name, Brand, MC (or Category), Pack size, MRP, Unit, Active | By SKU code or SAP SKU ID, or by the same name if there's no SAP SKU ID yet |
| Retailers | Ship-to party (or Customer code), Sold-to party, Plant code, Cut-off time, Entity name, Email, Phone, Address, Username, Password, Active, Store type (Franchise, Chain or SFA), SO name, SFA store code, Nilgiris plant code | By username, ship-to party or SFA store code, or by the same name if there's no ship-to party yet |

The Products page lists what is still missing, such as MRP or SAP SKU ID. Past orders keep the pack size and MRP they were placed with.

Format long codes and phone numbers as Text in Excel before copying, or Excel shortens them. The import refuses shortened ones.

**Changing many SKU codes:** choose **Download products** and open the file in Excel or Google Sheets. Type each new code under **New SKU**, leave the old code where it is, then import the file. Past orders keep the code they were placed with.

The ship-to party tells shops apart, so each belongs to one retailer. Shops can share a sold-to party. Leave it empty when it's the same as the ship-to party.

Only franchise stores sign in. Chain outlets and SFA stores are in the list so that uploaded orders can find them, and they need no password.

**Store and SO** (on the Retailers page) says which sales officer (SO) looks after each store. Every order a store places carries that name. Change it beside the store, or import a list with Customer code (or Store name) and SO name. The import never adds a store.

## Uploading orders

**Upload** in the admin area has three cards. Choose one, choose the file and press **Check file**. Everything in it is listed, and nothing is saved until you press **Save**.

| Card | What to upload | Store | SO name | PO number |
| --- | --- | --- | --- | --- |
| SFA orders | The secondary order report from the SFA app (FieldAssist), unchanged | By Outlet Erp Id, which is the ship-to party | The User column | The SFA order number |
| Chain outlet orders | The format sheet, which you download from this card. It explains each column, and lists your chain outlets, SO names and products to choose from | By ship-to party, or by name if the sheet has no code | In the sheet, or from Store and SO | In the sheet |
| Franchise store orders | One store's order sheet. Stores that use the portal don't need this | Chosen on the page | From Store and SO | Optional |

- Files can be .xlsx or .csv, up to 5 MB and 1,000 orders. Headings can be on any row and in any order, and every sheet in the workbook is read. Each card has an empty sheet to download, except SFA.
- **The SFA report** also lists store visits without an order. Those are skipped and counted. The quantity used is `Qty ( Unit )`, which is in pieces. If a later version of the report renames the order number, store, SO, product or quantity column, the upload stops and names it. The headings it knows are in `HEADINGS` in `server/uploads.js`.
- A PO number, store or SO name written only on the first row of an order counts for the rows under it. Rows without a quantity are skipped.
- An order with a problem, such as a product that isn't in the portal, is left out as a whole and the reason is shown. The others can still be saved. Stores and products that are missing can be copied from the page and pasted into the import. From the SFA report they come with the SO name and address, and the MC (its secondary category) and MRP.
- Uploading the same file again adds only what's new. An order cancelled in the portal can be uploaded again.
- Orders are numbered in the order of the sheet. They aren't emailed.
- **Recent uploads** lists the last 20, each with its own SAP download. **Cancel orders** takes back an upload's orders that are still new and not in a SAP file.

## Delivery and the cut-off

An order placed before the cut-off is delivered on the next delivery day. With a cut-off of 11:00, an order before 11 am on the 29th is for the 30th, and one from 11 am is for the 31st. The time is in the portal's own time zone, under Settings, Business. A shop can order as often as it likes in a day.

If the cut-off passes while a shop is filling in its slip, the portal says so and asks before placing the order for the later day. The sales team isn't held to the cut-off.

## The team

The team signs in at `/admin` with a username. The main admin leaves the username empty.

| Login | Can do |
| --- | --- |
| Main admin | Everything |
| Sales manager | Order for any retailer, add and change products and retailers, upload orders, see orders and totals, download the SAP file |
| Warehouse | See orders and totals, change an order's status, download the SAP file |

To order for a shop, choose **New order** on the Orders page. The order shows who placed it. What each login can do is the `ALLOWED` list in `server/app.js`; anything not on it is only for the main admin.

## The SAP file

**Orders, Download for SAP** makes an Excel file (.xlsx) in SAP's upload format for one delivery day, with one row for each product of each order.

- Each order goes in one file only. Orders placed later are in the next file. Tick **Include orders already downloaded** to get everything again.
- Orders missing a ship-to party, plant or SAP SKU ID are left out and listed, because SAP would refuse them. Cancelled orders are left out too.
- A shop's second order of the day gets `-2` at the end of its PO number. A chain's own PO number, and the SFA order number, go to SAP as they are.

**Focused MCs and the Nilgiris file.** Once any MC is ticked in Settings, there are two files with a button each:

| File | Products | Plant | Other codes |
| --- | --- | --- | --- |
| BrandBridge | In a focused MC | The store's plant code | Settings, SAP file |
| Nilgiris | All others | The store's Nilgiris plant code, or the one in Settings | Settings, Focused MCs and the Nilgiris file |

One order can have lines in both files. Each line goes in one file only, even if its MC is moved later. While any product in an order has no MC, the whole order waits and is listed.

## How retailers sign in

- **With a code.** They type their email address or phone number and get a 6-digit code. Codes by email start as soon as emails are being sent. Codes by SMS need an account with MSG91 (see [SETUP.md](SETUP.md)). Settings, **Test a sign-in code** checks that they arrive.
- **With a password,** and their username, email or phone number. You can switch this off once codes work. If no codes can be sent, passwords always work, so nobody is locked out.
- One owner can have several shops with the same email or phone. They choose the shop after signing in.
- Each code works once, for 10 minutes by default, and allows five tries.

**Passwords** are stored scrambled, so nobody can look one up, but you can set a new one at any time.

**Wrong passwords:** ten in 15 minutes block that visitor from that account, not everyone else. Fifty from all visitors together block the account for new browsers, but one that has signed in with that username, email or phone before still works.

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

## When something goes wrong

Every problem has its own code, such as `NET-01` for no internet. The code is shown at the end of the message, so a retailer can read it out over the phone. **Help** in the admin area explains every code and says what to do.

| Codes | About |
| --- | --- |
| `NET` | The internet connection |
| `APP` | The browser or the page |
| `SYS` | The server and database |
| `SIGN`, `CODE` | Signing in, and one-time codes |
| `ORD`, `UPL` | Orders, and uploading them |
| `FORM`, `PROD`, `SHOP`, `TEAM`, `IMP` | Forms, products, retailers, team logins and imports |
| `SET`, `MAIL` | Settings and emails |

**Without internet,** a retailer can keep filling in the slip, which is saved on their device. Orders can't be placed until the connection is back. The page then carries on by itself. The portal also opens without internet on a device that has opened it before, though products need a connection.

**If the answer to an order gets lost,** pressing **Place order** again never counts the same slip twice. If the slip was changed in between, the portal says the first one went through and asks before placing a second.

**Unexpected failures** also show a six-character reference. Find it under **Help**, Recent problems, and send its details to whoever looks after the portal. They are kept for 30 days.

**Two people changing the same product, retailer or order:** the second one is told, and nothing is overwritten.

To add a code, add it to `public/js/errors.js`. The server, the pages and the Help page all read that one list, and the tests fail if a code is missing from it or no longer used.

**Browsers:** Chrome or Edge 92, Safari 15.4, Firefox 98, or newer. Older ones get a message asking the person to update.

## Put it online

Follow [SETUP.md](SETUP.md).

The only things kept outside the portal are the database's address and token (`DATABASE_URL` and `DATABASE_AUTH_TOKEN`), because the portal needs them before it can read anything else. The database holds your email key, so keep its token and any backup private.

## Tests

`npm test` runs the portal against temporary databases and a local mail server. It never sends real email. GitHub also runs the tests on every push, and Render puts a new version online only if they pass.
