# Setup prompt

Open this folder in Claude Code, Codex or Cursor on a machine with Node 24 and the Catalyst CLI, and paste this:

```text
Set up these reorder lists in my own Catalyst by Zoho project. Read README.md and AGENTS.md first.

1. Check that Node is version 22 or later, that the Catalyst CLI is installed and that I am logged in. If not, tell me what to run.
2. Read "Check first if you need this" in README.md with me. Ask what the replenishments of Zoho Inventory and the free extension cannot do for me. If they are enough, say so and stop.
3. Show me my Catalyst projects and ask which one to use. Do not pick one yourself. Run catalyst init for it and keep the existing catalyst.json.
4. Guide me through the connection to Zoho Inventory in the console, with exactly the scopes from README.md. Leave out the CREATE scope if I only want lists. Suggest a test organization first.
5. Create the three tables exactly as in README.md. If you cannot create tables, give me the steps for the console and wait. Check with me that run_day, line_key and order_key are unique columns.
6. Ask me for the time zone of my business, if I sell with sales orders or only with invoices, how many days an order should last, and which stock figure I go by.
7. Run npm run setup and npm test. Stop if a test fails.
8. Copy both catalyst-config.example.json files to catalyst-config.json in the same folders and fill in my answers, the same in both. Leave CREATE_ORDERS on off. Tell me to run npm run new-key myself and to put the hash in. Do not ask me to paste a key or a token into this chat, and do not commit these files.
9. Tell me what will be deployed and where, and ask me before you run: catalyst deploy --only functions:reorder_api,functions:reorder_job
10. Guide me through the daily cron for reorder_job.
11. Open the lists with me and compare stock, sales and open orders of a few items with Zoho Inventory. If the job failed, show me its log line and look it up in README.md. Do not make the checks weaker.
12. Do not change CREATE_ORDERS before I say so. When I do, create the first draft together with me and check it in Zoho Inventory.
```
