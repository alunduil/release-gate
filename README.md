# release-gate

Approve a deployment only when its commit is on the repository's default branch, by answering GitHub's custom deployment protection rule from a Cloudflare Worker.

## How it decides

The `alunduil-release-gate` GitHub App sends the Worker a webhook when a run waits on an environment that enables the App as a protection rule. The Worker compares the run's commit with the repository's default branch, then answers the run with a comment naming the result.

| Compare result          | Decision |
| ----------------------- | -------- |
| `identical` or `behind` | Approved |
| Anything else           | Rejected |
| A GitHub API error      | Rejected |

If the Worker can't sign in to GitHub or can't post its decision, the run keeps waiting. The App's **Advanced** settings page lists the failed delivery, where you can redeliver it.

## Deploy

[`deploy.yml`](.github/workflows/deploy.yml) deploys every push to `main`. After replacing the App's key or webhook secret, run it by hand to deploy the new value.

[alunduil-infrastructure](https://github.com/alunduil/alunduil-infrastructure) manages the credentials, and pins the names of the workflow file and the Worker. Renaming either breaks the gate.

## Develop

Requires the Node.js version in [`.nvmrc`](.nvmrc), pnpm, and [prek](https://prek.j178.dev).

```sh
pnpm install
prek install
pnpm run test
```
