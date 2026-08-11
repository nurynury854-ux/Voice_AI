# Setup — getting the two API keys

You need two accounts (Azure, plus one model provider). Budget about 20 minutes. Both have free/cheap tiers that
comfortably cover two personal users.

At the end you will have three values to paste into `.env`:

```
AZURE_SPEECH_KEY=...
AZURE_SPEECH_REGION=...
GEMINI_API_KEY=...        # or ANTHROPIC_API_KEY, see section 2
```

---

## 1. Azure Speech Services (speech-to-text + text-to-speech)

### 1.1 Create an Azure account

Go to **<https://azure.microsoft.com/free>** and sign up.

- Requires a Microsoft account, a phone number, and a credit card for identity
  verification. The card is not charged unless you explicitly upgrade.
- New accounts get $200 of credit for 30 days plus an always-free tier.

### 1.2 Create a Speech resource

1. Go to **<https://portal.azure.com>**.
2. Search for **"Speech"** in the top search bar and pick **Speech services**.
3. Click **Create**.
4. Fill in:
   - **Subscription** — your subscription (there will only be one).
   - **Resource group** — click *Create new*, name it `voice-ai`.
   - **Region** — see the note below before choosing.
   - **Name** — anything, e.g. `voice-ai-speech`.
   - **Pricing tier** — **Free F0** to start.
5. Click **Review + create**, then **Create**. It takes a minute or two.

> **Choosing a region.** Not every region serves every neural voice. `eastus`
> is the safest default and has the widest voice coverage. Once the resource
> exists you can verify Kazakh/Mongolian voices are actually available there
> with `npm start -- voices --lang kk` — if the list comes back empty, delete
> the resource and recreate it in `eastus`.

### 1.3 Copy the key and region

1. Open the resource you just created.
2. In the left sidebar click **Keys and Endpoint**.
3. Copy **KEY 1** → this is `AZURE_SPEECH_KEY`.
4. Note the **Location/Region** → this is `AZURE_SPEECH_REGION`.

> ⚠️ Use the region **slug**, not the display name. It is `eastus`, not
> `East US`. Getting this wrong produces a confusing 404 rather than an auth
> error.

### 1.4 What the free tier gives you

| | Free (F0) | Paid (S0) |
|---|---|---|
| Speech-to-text | 5 audio hours / month | ~$1 per audio hour |
| Text-to-speech | 500,000 characters / month | ~$16 per 1M characters |
| Rate limiting | Aggressive | Generous |

For two people asking a handful of questions a day, F0 is genuinely enough.
The one thing that will bite you is **throttling**: F0 rejects bursts with HTTP
429. If you hit that during testing, switch the resource to **S0** — for this
usage level the real bill will be cents per month.

---

## 2. The language model

You need **one** of these. Gemini is the default.

### Option A — Gemini (default)

1. Go to **<https://aistudio.google.com/apikey>** and sign in with a Google account.
2. Click **Create API key** and pick a Google Cloud project (or let it make one).
3. Copy the key — this is `GEMINI_API_KEY`. It starts with `AIza`.

In `.env`:

```
LLM_PROVIDER=gemini
GEMINI_API_KEY=AIza...
```

The default model is `gemini-3.6-flash` — fast enough for a voice loop and
strong enough for open-ended questions. To check what your key can actually
reach, and confirm that model exists:

```bash
npm start -- models
```

If it reports the configured model is missing, pick another from the list and
set `LLM_MODEL` in `.env`.

> **Free vs paid tier.** A free AI Studio key works, but is rate-limited and
> Google may use the data to improve their products. A paid (billing-enabled)
> project lifts the limits and excludes your data from training. For real
> testing with family recordings, use the paid tier.

### Option B — Anthropic (alternative)

1. Go to **<https://console.anthropic.com>**, sign up, and add a payment method.
2. **Add at least $5 of credit** — the API is prepaid, and a key with no credit
   behind it fails in a way that looks like a broken key.
3. **Settings → API keys → Create Key**. Copy it immediately; it is shown once.

> ⚠️ A Claude Pro or Max subscription does **not** include API credits. They are
> separate products.

In `.env`:

```
LLM_PROVIDER=anthropic
ANTHROPIC_API_KEY=sk-ant-...
```

### Switching between them

Both keys can live in `.env` at once. Switch per-run without editing anything:

```bash
npm start -- --provider gemini    --lang kk --file q.m4a
npm start -- --provider anthropic --lang kk --file q.m4a
```

That is worth doing at least once on the same recording — answer quality in
Kazakh and Mongolian is exactly the kind of thing to measure rather than assume.

## 3. Wire it up

```bash
cd ~/Desktop/Voice_AI
cp .env.example .env
```

Open `.env` in a text editor and paste in the three values. Then:

```bash
npm run selftest
```

This checks all three things independently and tells you exactly which one is
wrong if something fails. When it passes, you will hear a sentence spoken in
Kazakh — that confirms the whole synthesis path works end to end.

---

## Troubleshooting

| Symptom | Cause |
|---|---|
| `401 Unauthorized` from Azure | Key is wrong, or belongs to a resource in a different region than `AZURE_SPEECH_REGION`. |
| `404 Not Found` from Azure | Region slug is wrong. Use `eastus`, not `East US`. |
| `429 Too Many Requests` | F0 tier throttling. Wait, or upgrade the resource to S0. |
| `voices` command returns nothing | That region does not serve those voices. Recreate the resource in `eastus`. |
| `Gemini rejected the API key` | Key typo, or it belongs to a deleted project. |
| `Gemini has no model called ...` | Run `npm start -- models` and set `LLM_MODEL` to one that exists. |
| Gemini `429` | Free-tier rate limit. Wait, or enable billing on the project. |
| Anthropic `authentication_error` | Key typo, or the key was revoked. |
| Anthropic `credit balance is too low` | Add credit in Billing. This is not a key problem. |
