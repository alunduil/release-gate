# release-gate

A Cloudflare Worker that approves a deployment only when its commit is on the repository's default branch. It answers GitHub's [custom deployment protection rules](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/create-custom-protection-rules).

## How it decides

When an environment uses the `alunduil-release-gate` GitHub App as a protection rule, each run that deploys to it waits for the Worker's decision. The Worker approves a run when both conditions hold:

- `push`, `release`, or `workflow_dispatch` triggered the run. Other events can run code that isn't in the run's commit. For example, a `pull_request` run includes the base branch, which the pull request's author chooses.
- GitHub reports the commit as `identical` to the default branch or `behind` it.

The Worker rejects every other run, and any run it can't check because a GitHub API request fails. Its comment on the run gives the reason.

If the Worker can't sign in to GitHub or post its decision, the run keeps waiting. To retry, redeliver the webhook from the App's **Advanced** settings page.

## Deploy

[`deploy.yml`](.github/workflows/deploy.yml) deploys every push to `main`. After replacing the App's key or webhook secret, run the workflow by hand to deploy the new value.

[alunduil-infrastructure](https://github.com/alunduil/alunduil-infrastructure) manages the credentials and relies on the names of the workflow file and the Worker. Renaming either breaks the gate.

## Develop

Requires the Node.js version in [`.nvmrc`](.nvmrc), pnpm, and [prek](https://prek.j178.dev).

```sh
pnpm install
prek install
pnpm run test
```
