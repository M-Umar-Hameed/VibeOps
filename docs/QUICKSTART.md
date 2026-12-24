# VibeOps Quickstart

**Non-developers:** Start with the [End-User Guide](USER_GUIDE.md).

This guide will take you from installation to your first successfully promoted ticket in under 10 minutes.

## Prerequisites
- Node.js 20 or newer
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

### Step 2: Agent Detection
- VibeOps looks for agent CLIs installed on your computer and lists them.
- Click **Set up agents**. This writes your configuration file so VibeOps knows how to route tickets to your local agents.
- If no agent is found, the button reads **Continue without agents**. Install an agent and sign in later, under **Settings**, **AI models**.

### Step 3: First Ticket
- Write a short **Title** and **Description** for your first task.
  - *Example Title:* "Add a health check endpoint"
  - *Example Description:* "Add a simple GET /health endpoint that returns { status: 'ok' }"
- Click **Start**.

## 3. The Forge (Execution)
The wizard opens the **Forge** page. Your new ticket is in the list on the left.

- Click the ticket, then click **Run pipeline**.
- VibeOps provisions a sandbox and delegates the task to the agent.
- Watch the progress under **Run status**. **Show details** opens the output stream of the agent.

## 4. Review & Promote
- Once the agent finishes, the ticket status changes to `review`.
- Under **Sandbox**, click **View diff** to read the changes of the agent.
- If everything looks good, click **Promote** to merge the changes into your main branch.

You have now automated your first coding task with VibeOps.
