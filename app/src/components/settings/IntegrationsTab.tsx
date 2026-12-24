import { WorkspacesCard, ProjectWorkspaceRow } from "./WorkspacesCard.js";
import { ObsidianIntegrationCard } from "./ObsidianIntegrationCard.js";
import { PlatformIntegrationCard } from "./PlatformIntegrationCard.js";
import { ProjectBindingsCard } from "./ProjectBindingsCard.js";
import { ProjectVaultCard } from "./ProjectVaultCard.js";
import { useProject } from "../../context/project.js";

export function IntegrationsTab() {
  const { projects, activeProjectId } = useProject();
  const activeProject = activeProjectId ? projects.find(p => p.id === activeProjectId) : null;

  if (activeProject) {
    return (
      <div>
        <div className="mb-8 border-b border-white/10 pb-6">
          <h2 className="text-[15px] font-semibold text-on-surface mb-2">Connections for {activeProject.name}</h2>
          <p className="text-on-surface-variant text-sm max-w-2xl">
            Connections that apply to this project only
          </p>
        </div>

        <div className="grid grid-cols-1 @3xl:grid-cols-2 gap-6 max-w-5xl">
          <div className="card rounded-xl p-6 flex flex-col gap-4">
            <h3 className="text-[15px] font-semibold text-on-surface">Workspace</h3>
            <ProjectWorkspaceRow project={activeProject} />
          </div>

          <ProjectVaultCard projectId={activeProject.id} projectName={activeProject.name} />

          <ProjectBindingsCard
            projectId={activeProject.id}
            id="github"
            title="GitHub"
            subtitle="Issues and projects"
            bindingKey="github.repo"
            label="Repository (e.g. owner/repo)"
            placeholder="owner/repo"
            globalCredentialKey="github.token"
          />

          <ProjectBindingsCard
            projectId={activeProject.id}
            id="gitlab"
            title="GitLab"
            subtitle="Issues and epics"
            bindingKey="gitlab.project"
            label="Project path (e.g. owner/project)"
            placeholder="owner/project"
            globalCredentialKey="gitlab.token"
          />

          <ProjectBindingsCard
            projectId={activeProject.id}
            id="jira"
            title="Jira"
            subtitle="Issues and sprints"
            bindingKey="jira.project"
            label="Jira project key"
            placeholder="e.g. ENG"
            globalCredentialKey="jira.token"
          />

          <ProjectBindingsCard
            projectId={activeProject.id}
            id="asana"
            title="Asana"
            subtitle="Tasks and workflows"
            bindingKey="asana.projectGid"
            label="Asana project GID"
            placeholder="e.g. 1234567890"
            globalCredentialKey="asana.token"
          />
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="mb-8 border-b border-white/10 pb-6">
        <h2 className="text-[15px] font-semibold text-on-surface mb-2">Integrations</h2>
        <p className="text-on-surface-variant text-sm max-w-2xl">
          Bring tickets from GitHub, GitLab, Jira or Asana into VibeOps
        </p>
      </div>

      <div className="grid grid-cols-1 @3xl:grid-cols-2 gap-6 max-w-5xl">
        <WorkspacesCard />
        <ObsidianIntegrationCard />

        <PlatformIntegrationCard
          id="github"
          title="GitHub"
          subtitle="Issues and projects"
          fields={[
            { key: "github.repo", label: "Repository (e.g. owner/repo)", placeholder: "owner/repo" },
            { key: "github.token", label: "Personal access token", type: "password", link: { text: "Get a token", url: "https://github.com/settings/tokens" } }
          ]}
        />

        <PlatformIntegrationCard
          id="gitlab"
          title="GitLab"
          subtitle="Issues and epics"
          fields={[
            { key: "gitlab.url", label: "Host URL", placeholder: "https://gitlab.com" },
            { key: "gitlab.token", label: "Personal access token", type: "password", link: { text: "Get a token", url: "https://gitlab.com/-/profile/personal_access_tokens" } }
          ]}
        />

        <PlatformIntegrationCard
          id="jira"
          title="Jira"
          subtitle="Issues and sprints"
          fields={[
            { key: "jira.url", label: "Jira URL", placeholder: "https://your-domain.atlassian.net" },
            { key: "jira.token", label: "API token", type: "password", link: { text: "Get a token", url: "https://id.atlassian.com/manage-profile/security/api-tokens" } }
          ]}
        />

        <PlatformIntegrationCard
          id="asana"
          title="Asana"
          subtitle="Tasks and workflows"
          fields={[
            { key: "asana.workspace", label: "Workspace ID", placeholder: "e.g. 1234567890" },
            { key: "asana.token", label: "Personal access token", type: "password", link: { text: "Get a token", url: "https://app.asana.com/0/my-apps" } }
          ]}
        />

        <PlatformIntegrationCard
          id="rrmservices"
          title="RRM Services"
          subtitle="Used by VibeOps"
          fields={[
            { key: "rrmservices.url", label: "Endpoint URL", placeholder: "https://api.rrmservices.com" },
            { key: "rrmservices.token", label: "Service token", type: "password" }
          ]}
        />
      </div>
    </div>
  );
}
