# Providers

Connect a provider with one command, in a terminal:

```sh
cloudycloud providers add NAME
```

It says where to get the key, asks for it, checks it, and saves it in `~/.config/cloudy-cloud/env` on your computer. For a sandbox service it also starts one small sandbox, runs a command, copies a file, checks git, and deletes the sandbox. The provider joins your list only when all of that worked. `--first` puts it at the front. `cloudycloud providers test NAME` runs the same test again.

You use your own account at each service, and the service bills you directly.

## Sandbox services

| Name | What it asks for | Where your GitHub and model keys go | Agent sandbox |
| --- | --- | --- | --- |
| `vercel` | A token from [vercel.com/account/tokens](https://vercel.com/account/tokens) limited to one project, and that project's ID | Off the sandbox: Vercel's network adds them to requests | Share links; egress allow list |
| `daytona` | A key from [app.daytona.io/dashboard/keys](https://app.daytona.io/dashboard/keys) with Sandboxes write and delete. Add Secrets manage to keep keys off the sandboxes | Off the sandbox with Secrets manage; otherwise on it, after you agree | Share links; egress allow list |
| `blaxel` | A workspace API key of a service account with the role member | On the sandbox, after you agree | No share links or allow list |
| `modal` | A service user's token ID and token secret. Needs Node 22 | On the sandbox, after you agree; off it with `CLOUDY_CLOUD_MODAL_KEYS_AT_PROXY=yes` | Share links; egress allow list |
| `cloudflare` | An API token with Workers Scripts Edit and Containers Edit, and your account ID. Needs the Workers Paid plan, and Node 22.19 for the setup | Off the container: a Worker in your account adds them to requests | Egress allow list |
| `e2b`, `boat`, `instabox` | An API key | [README](../README.md) | [README](../README.md) |

Providers in one list must all handle your keys the same way, because a job may start on any of them.

Coordinators run on Instabox only. On the others, start cloud agents from your own session.

**Cloudflare.** The setup deploys one Worker named `cloudycloud-sandbox-…` into your account. The API token is used for that and is not saved. Run `cloudycloud providers add cloudflare` again to update the Worker. To remove it, delete the Worker in the Cloudflare dashboard.

**Modal.** It uses the optional npm package `modal`, which npm installs with Cloudy Cloud. The first start builds the agent image, so it takes longer.

### Settings

| Setting | What it does |
| --- | --- |
| `DAYTONA_SNAPSHOT`, `DAYTONA_TARGET` | The snapshot to start from, and the region |
| `BLAXEL_MEMORY_MB`, `BLAXEL_WORKSPACE` | Memory of each sandbox, and the workspace |
| `MODAL_ENVIRONMENT` | The Modal environment, when it is not the default one |
| `VERCEL_SANDBOX_TEAM_ID` | The Vercel team, when the token reaches several |

## Whole servers

Cloudy Cloud rents a server, installs microsandbox on it, and runs each agent in its own microVM there. No sandbox service is involved. The server is reached only over SSH, with a key made for it. Your GitHub and model keys go to that server, which adds them to requests that leave a microVM; the agent's microVM never holds them. The vendor's own key stays on your computer.

The identity of the server is saved at the first sign-in, and a different computer at that address is refused after that.

| Name | What it asks for | Smallest charge |
| --- | --- | --- |
| `vultr` | An API key. If your account limits API access by address, allow this computer's | 1 hour |
| `phoenixnap` | A client ID and client secret with the scopes bmc and bmc.read | 1 hour |
| `scaleway` | A secret key with ElasticMetalFullAccess and SSHKeysFullAccess, and the project ID | 1 hour |
| `ovh` | An application key, application secret and consumer key, from the link the command prints | 1 hour |
| `gcore` | An API token with the role Engineers. Outgoing traffic is billed per GB on top | 1 minute |
| `aws` | An access key with the [policy below](#aws), and a quota of at least 8 vCPUs. Outgoing traffic is billed per GB on top | 1 minute |
| `google` | A service account key file, in a project with billing. Outgoing traffic is billed per GB on top | 1 minute |
| `latitude` | An API key and a verified account. Outgoing traffic over 20 TB per server is billed per GB on top | 1 hour |
| `cherry` | An API key, a verified identity and credit in the team | 1 hour |

`aws` and `google` rent virtual servers that can run microVMs (nested virtualization). The others rent whole physical servers.

```sh
cloudycloud providers add phoenixnap
cloudycloud servers types phoenixnap
cloudycloud servers rent phoenixnap --type TYPE --hours 4
```

- `rent` shows the price and the total before tax, and orders only after you say yes.
- The server joins the front of your provider list when it is ready. Agents then start there without another setting.
- Your computer gives it back at the end of its last paid hour. It needs to be on and online then. `cloudycloud servers extend NAME --hours N` keeps it longer, and `cloudycloud servers release NAME` ends it now.
- A return counts only when the provider confirms that the server is gone. Until then `cloudycloud servers` keeps listing it.
- Coding agents can rent only within the amount you set in a terminal: `cloudycloud servers limit 20 USD`. It starts at zero. Where traffic is billed per GB (`gcore`, `aws`, `google`, `latitude`), the total cannot be known in advance, so only you can rent, in a terminal.

### AWS

A new AWS account may use 5 vCPUs, and the smallest server here has 8. [Ask for more](https://console.aws.amazon.com/servicequotas/home/services/ec2/quotas/L-1216C47A) in the region you rent in. `CLOUDY_CLOUD_AWS_REGIONS` lists the regions to offer, separated by commas (default `us-east-1`).

This policy lets the key order servers and delete only the ones that Cloudy Cloud made:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["ec2:DescribeInstances", "ec2:DescribeInstanceTypes", "ec2:DescribeImages", "ec2:DescribeVpcs", "ec2:DescribeSubnets", "ec2:DescribeVolumes", "ec2:DescribeNetworkInterfaces", "ec2:DescribeKeyPairs", "ec2:DescribeSecurityGroups", "ec2:RunInstances", "ec2:CreateSecurityGroup", "ec2:ImportKeyPair", "pricing:GetProducts"],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": "ec2:CreateTags",
      "Resource": "*",
      "Condition": { "StringEquals": { "ec2:CreateAction": ["RunInstances", "CreateSecurityGroup", "ImportKeyPair"] } }
    },
    {
      "Effect": "Allow",
      "Action": ["ec2:TerminateInstances", "ec2:AuthorizeSecurityGroupIngress", "ec2:DeleteSecurityGroup", "ec2:DeleteKeyPair"],
      "Resource": "*",
      "Condition": { "StringLike": { "aws:ResourceTag/cloudycloud-marker": "cc-*" } }
    }
  ]
}
```

### Google Cloud

`CLOUDY_CLOUD_GOOGLE_ZONES` lists the zones to offer, separated by commas (default `us-central1-a`). Enable the Cloud Billing API to see prices.
