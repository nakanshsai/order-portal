# Going live

Four accounts, in this order. Do step 1 first, because its DNS records can take a while to be noticed.

The pages people see and the server behind them are one program, so there is a single thing to host.

The portal works without step 1. Until then it sends nothing, and the **Emails** page in the admin area shows what each email would say.

**Keep these private.** Don't send keys, tokens or passwords by email or chat, or put them in the code. The database address and token go into Render's form (step 4). Everything else goes into the portal's own Settings page (step 5).

## 1. Resend, which sends the emails

1. Sign up at [resend.com](https://resend.com).
2. Open **Domains**, choose **Add domain** and enter `brandbridge.net`.
3. Resend shows a few DNS records. Add each one where brandbridge.net's DNS is managed, usually the company you bought the domain from.
   - Copy and paste them exactly.
   - Leave `.brandbridge.net` off the end of the name if your DNS provider adds it for you.
   - Only add records. Don't change or delete existing ones, because your normal mailboxes rely on them.
4. Back in Resend, press **Verify**. It often takes about 15 minutes, and occasionally up to 72 hours.
5. Open **API keys** and create one with sending access. It is shown once, so keep it somewhere safe for step 5.

Done when: the domain shows as verified and you have a key.

## 2. GitHub, which holds the code

1. Sign up at [github.com](https://github.com).
2. Create a new repository called `order-portal`. Choose **Private**, and leave it empty.
3. Upload this folder to it. Claude can do this for you once the repository exists; you'll be asked to sign in to GitHub yourself.

`.env` and the `data` folder are left out automatically, so your orders, products and passwords are never uploaded.

Done when: you can see the `server` and `public` folders on GitHub.

## 3. Turso, which stores products, retailers and orders

1. Sign up at [turso.tech](https://turso.tech).
2. Create a database called `order-portal`. If it asks for a location, choose Mumbai.
3. Copy the database URL, which starts with `libsql://`.
4. Create a token for that database with full (read and write) access. If it asks when the token should expire, choose never, or the portal will stop on that date.

Done when: you have the URL and the token.

**You don't create any tables.** Leave the database empty. The portal adds them the first time it starts:

| Table | Holds | You fill it from |
| --- | --- | --- |
| `products` | Your SKUs, with SAP SKU ID, brand, category, pack size and MRP | Products, by adding or importing |
| `retailers` | Each shop's entity name, customer code, email, phone, username and scrambled password | Retailers, by adding or importing |
| `staff` | The team's names, usernames, what they can do, and scrambled passwords | Settings, Team |
| `orders` | One row per order: number, shop, date, delivery day, status, note, SO name, PO number and expiry date | Orders placed by retailers, or uploaded |
| `order_items` | The SKUs and quantities in each order, and which SAP file each is in | Orders placed by retailers, or uploaded |
| `uploads` | Each file of orders that was uploaded: its name, when, and by whom. The file itself isn't kept | Upload |
| `order_emails` | Each order's emails and whether they were sent | The portal |
| `settings` | Everything on the Settings page, and your scrambled admin password | Settings |
| `sessions` | Who is signed in | The portal |
| `sign_in_codes` | One-time codes from the last day, scrambled | The portal |
| `problems` | Unexpected failures from the last 30 days, shown under Help | The portal |

A portal that is already running gets new tables and columns by itself when a new version starts. Nothing in it is lost.

## 4. Render, which runs the website

1. Sign up at [render.com](https://render.com) using your GitHub account.
2. Choose **New**, then **Blueprint**, and connect the `order-portal` repository.
3. Fill in the form with the two values from step 3: `DATABASE_URL` and `DATABASE_AUTH_TOKEN`.
4. Deploy it, then open the address Render gives you.

Later versions go live only after GitHub has run the tests and they pass. Check that **Settings**, **Auto-Deploy** says **After CI checks pass**.

Render asks for these only once. To change one later, open the service in Render and go to **Environment**.

Done when: the sign-in page opens.

## 5. First run

The online portal starts empty, with its own settings.

1. Open the address with `/admin` on the end. It asks for a setup code, so that nobody else can claim your portal first. In Render, open the service, choose **Logs** and copy the code.
2. Enter your business name and choose your admin password. Use a different one from the portal on your computer. Under **Settings**, **Business**, add the phone number or email retailers should use for help.
3. Go to **Settings**, then **Sending email**. Enter the address orders go to, and the address they come from, which must end in the domain you verified. Choose Resend and paste the key from step 1.
4. On your computer's portal, choose **Products**, then **Download products**. Online, choose **Import products** and pick that file.
5. **Retailers**: add yourself as a test retailer with your own email address.
6. Sign in as that retailer in a private browser window and place an order.
7. Check that the order arrived at the address orders go to, and that you got the retailer's copy. If either is missing, the admin area shows why.
8. Add your real retailers and send each one their sign-in details.

## 6. Sign-in codes by SMS

Codes by email work after step 5, with nothing else to set up. For SMS, India's rules need some paperwork first, which can take one to two weeks:

1. Register BrandBridge on a telecom operator's DLT portal, then register a sender ID and the wording of the message there.
2. Sign up at [msg91.com](https://msg91.com) and add that sender ID and wording as an OTP template.
3. In the portal, open **Settings**, then **Retailer sign-in**. Choose MSG91 and enter the auth key and template ID.
4. Use **Test a sign-in code** with your own phone number. If it can't be sent, the reason is shown there.

## If the portal doesn't start

Open the service in Render and choose **Logs**. The portal writes a code and the reason there:

| Code | What it means | What to do |
| --- | --- | --- |
| `SYS-02` | The database can't be reached | Check that the database is running in Turso. The portal keeps trying for two minutes |
| `SYS-07` | The database refused the token | Create a new token in Turso, and put it in `DATABASE_AUTH_TOKEN` under **Environment** |
| `SYS-08` | The database refused the request | Check in Turso whether the plan's limit is used up or the database is blocked |
| `SYS-09` | The database address is wrong | Copy it again from Turso into `DATABASE_URL`. It starts with `libsql://` |

If a new version can't start, Render keeps the previous one running. Every other code is explained in the admin area under **Help**.

## Later

- **Your own address:** to use something like orders.brandbridge.net, open the service in Render, go to **Settings**, then **Custom Domains**. Render shows the DNS record to add.
- **No waiting:** Render's free plan sleeps after 15 minutes without visitors, and the next visit takes about a minute. Moving the service to a paid plan stops that.
- **Without Turso:** on a paid plan you can attach a disk instead. Set `DATABASE_URL` to a file on it, such as `file:/var/data/orders.db`, and leave the token empty. Never use a file on the free plan: it is erased at every restart.
