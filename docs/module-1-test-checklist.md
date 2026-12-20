# Module 1 test checklist

Run before the Module 1 demo, on staging or locally with the seed data (`npm run db:seed`).
All seeded accounts use the password `Martify#Test2026`. Staff sign-in asks for an emailed code:
locally it is shown by `GET /api/v1/dev/outbox?to=<email>` or in the API log.

Automated part (must pass first):

- [ ] `npm test` in backend/ passes (auth, roles and permissions, vendor approval, product visibility, settings, jobs).
- [ ] `node scripts/e2e-smoke.mjs` passes against the running local stack.
- [ ] `npm run build` and `npm run lint` in frontend/ finish without errors.

Mark each line Pass or Fail, with a note for every Fail. Check on a phone (360 px wide) and on desktop.

## 1. Accounts and sign-in

- [ ] Register as a customer; registration is refused until the Terms box is ticked.
- [ ] The email code verifies the email; a wrong code is refused; after five wrong codes the code is locked.
- [ ] Mobile code: no SMS account yet, so the code arrives by email and verifies the mobile number.
- [ ] Sign in and sign out; a wrong password shows a general message (it does not say which part was wrong).
- [ ] Forgot password: the email link resets the password; the old sessions stop working.
- [ ] Staff (for example `marketplace.admin@martify.test`) must enter the emailed code after the password.
- [ ] After signing out, open `/sell-on-martify`, `/account` and `/admin`: no "Something went wrong" page.

## 2. Roles and permissions

- [ ] A customer opening `/admin` or `/vendor` sees "You do not have access to this area" with a neutral header (no admin badge or links).
- [ ] A vendor opening `/admin` sees the same page.
- [ ] Each back-office role sees only its own menu items (Super Admin, Marketplace Admin, Finance Admin, Warehouse Manager, DC Manager, Retail Point Operator, Delivery Partner).
- [ ] Super Admin removes a permission from a role; the user loses that screen at once; the change is in the Audit log.
- [ ] A Warehouse Manager only sees the Gauteng warehouse they are assigned to.

## 3. Vendor registration and approval

- [ ] Apply as a new vendor (multi-step form with ID, proof of address, bank letter and CIPC documents).
- [ ] The "Application received" page shows the real store name and reference (also for the seeded vendor `vendor.kiln@martify.test`).
- [ ] A pending vendor cannot add products.
- [ ] Marketplace Admin opens the application, views the documents, approves it; the vendor gets an email.
- [ ] Reject with a reason: the vendor sees the reason. Suspend an approved vendor: their products disappear from the shop.
- [ ] Bank account numbers are shown masked (last four digits) everywhere.

## 4. Products and catalogue

- [ ] The approved vendor adds a product with variants, images, SKU, barcode, VAT, weight, dimensions and return eligibility.
- [ ] The product waits for approval; after approval it appears in the shop.
- [ ] Vendor shipping preferences and vendor prices save and show again after reload.
- [ ] Admin: Categories (add a subcategory, switch a category off: its products disappear), Brands, Products (approve or reject with a reason).
- [ ] All nine provincial warehouses are listed in admin.

## 5. Storefront

- [ ] Home page shows live categories, featured products, new arrivals and best sellers.
- [ ] Shop, Category, Subcategory, Product detail and Compare pages work.
- [ ] Search finds products by name, brand, vendor and category; filters (category, brand, price, on sale) and sorting work; pages change.
- [ ] Search results show "Related categories" taken from the results (or no row when there are none), never fixed tags.
- [ ] The wishlist badge in the header is hidden until something is saved, then shows the real count.
- [ ] Static pages: Terms, Privacy, Returns, Delivery, About, Contact, Help Centre. Contact form sends.
- [ ] Newsletter sign-up records marketing consent; the cookie banner appears once and remembers the choice.

## 6. Settings and jobs

- [ ] Admin Settings show the recommended values (commission by category, Retail Point fees, delivery bands, free-delivery threshold, payouts, retention).
- [ ] Change a setting; it is saved, audited and used at once. An invalid value (for example a negative fee) is refused.
- [ ] The never-used account clean-up job is scheduled (02:30 daily) and keeps accounts that have signed in.

## 7. Staging and handover

- [ ] Staging site is live over HTTPS with `NODE_ENV=production`, `DEV_OUTBOX=false` and its own secrets.
- [ ] CI runs on every push for both repositories and builds the Docker images.
- [ ] Database backups are scheduled.
