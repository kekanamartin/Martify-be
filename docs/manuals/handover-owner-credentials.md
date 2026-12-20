# Handover: what the owner must create and keep

Names only. **Never** put the values in email, chat, documents or git. Keep them in a password manager with two trusted holders, and one sealed paper copy of the encryption key.

| # | What | Where it is made | Used for (setting name) | Who holds it |
|---|---|---|---|---|
| 1 | Domain name and DNS login | domain registrar | public address (`APP_URL`, `API_PUBLIC_URL`, `CORS_ORIGINS`) | owner |
| 2 | Server or hosting account | hosting provider | runs the API, worker, website | owner |
| 3 | Database login and database address | managed PostgreSQL or the server | `DATABASE_URL` | owner |
| 4 | Login signing secret | generated on the server | `JWT_SECRET` | owner |
| 5 | Data encryption key (64 hex characters) | generated on the server | `DATA_ENCRYPTION_KEY` (bank numbers, private documents). **Losing it makes them unreadable** | owner + sealed paper copy |
| 6 | PayFast merchant ID, merchant key, passphrase | PayFast dashboard (sandbox first, then live) | `PAYFAST_MERCHANT_ID`, `PAYFAST_MERCHANT_KEY`, `PAYFAST_PASSPHRASE` | owner |
| 7 | Shipday API key | Shipday dashboard | `SHIPDAY_API_KEY` | owner |
| 8 | Shipday webhook token (a long random string you choose) | Shipday webhook settings and the server | `SHIPDAY_WEBHOOK_SECRET` | owner |
| 9 | Email (SMTP) host, user, password, sender address | email provider | `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM` | owner |
| 10 | SMS provider account and key | SMS provider (not connected yet; codes also go by email) | `SMS_DRIVER` and a future key | owner |
| 11 | File storage bucket and keys (if not using the server disk) | S3-compatible provider | `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | owner |
| 12 | Backup storage account | off-server storage provider | where backup copies are sent | owner |
| 13 | Super Admin account (email, password, phone for codes) | created at first release | first administrator; then staff are added in the app | owner |
| 14 | Container registry login (if images are pushed) | registry provider | deployment | owner |
| 15 | GitHub (or code host) owner account | code host | source code, CI | owner |
| 16 | API keys for Martify's own devices (optional) | API Integrations page | `X-API-Key` for `/integrations/ping` and future endpoints | Super Admin |

Also needed from the business (not credentials): company registration and VAT number for invoices, Information Officer, bank account for payouts, the commission rates, fees and delivery bands, and the legal wording for terms and privacy.

Change a secret: put the new value on the server, restart. For `DATA_ENCRYPTION_KEY`, first set `DATA_ENCRYPTION_KEY_PREVIOUS` to the old key, then the new key, so old data stays readable.
If a secret leaks: change it at once at the provider (PayFast, Shipday, SMTP, database), then on the server, and check Audit Logs and Webhook events for anything unusual.
