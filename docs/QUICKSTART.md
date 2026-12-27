# VibeOps Quickstart

**Non-developers:** Start with the [End-User Guide](USER_GUIDE.md).

This guide will take you from installation to your first successfully promoted ticket in under 10 minutes.

## Prerequisites
- Node.js 20 or newer
- Git, from https://git-scm.com (VibeOps makes its working copies with it)
- An autonomous coding agent installed on your machine (e.g. Claude Code, Antigravity, or Codex)

## 1. Start VibeOps
Run the VibeOps REST API from the terminal. This launches it on `http://127.0.0.1:41787`:
```bash
npm run dev
```
The desktop app spawns the same server on that port, so you do not need to run it yourself when using the app.

## 2. Onboarding Wizard
When you open VibeOps for the first time, you will be greeted by the Onboarding Wizard.

### Step 1: Create your project
- Enter your project's name.
- (Optional) Enter the absolute path to your local repository in **Folder (optional)**, or pick it with **Browse** in the desktop app.
- Click **Create project**.

### Step 2: Who does the work
- VibeOps looks for agent programs on your computer and lists them.
- If it finds none, it shows three ways to get going. One of them is enough:
  - a program with your own subscription (Claude Code, Codex, Gemini or Antigravity): install it, sign in there, then click **Look again**;
  - a model on this computer: **Local models** opens the right card in the settings;
  - an API key, for example from OpenRouter: **API keys** opens the right card in the settings.
- Click **Open the chat**. Ask about your project there, or let the agent work on it.

## 3. The Forge (Execution)
For work that needs a plan, a separate worker and a reviewer, open the **Forge** page.

- Describe the work in the box on the left. The first line becomes the title.
  - *Example:* "Add a health check endpoint", and below it "Add a simple GET /health endpoint that returns { status: 'ok' }"
- Click **Run it**.
- VibeOps provisions a sandbox and delegates the task to the agent.
- Watch the progress under **Run status**. **Show details** opens the output stream of the agent.

## 4. Review & Promote
- Once the agent finishes, the ticket status changes to `review`.
- Under **Sandbox**, click **View diff** to read the changes of the agent.
- If everything looks good, click **Promote** to merge the changes into your main branch.

You have now automated your first coding task with VibeOps.
