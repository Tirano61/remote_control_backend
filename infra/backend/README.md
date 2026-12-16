# Deployment of remote_control_backend

Setup, operation and troubleshooting:
[docs/GITHUB_ACTIONS_DEPLOYMENT.md](../../docs/GITHUB_ACTIONS_DEPLOYMENT.md). This page
is only about testing these scripts.

## Lab

`lab/lab.sh` prepares a server, deploys to it over SSH and causes every failure, with the
same scripts as production: real systemd, sshd, sudo, Nginx, PostgreSQL and coturn. It
does not test GitHub Actions, only what the workflow runs.

**It deletes and creates users, services and files.** It only runs as root on a machine
with `/etc/rc-deploy-lab`. Never create that file on the VPS.

From Windows, in a WSL distro that is deleted afterwards. Docker Desktop is not needed.

```powershell
# Image: https://cloud-images.ubuntu.com/wsl/releases/24.04/current/
wsl --import rc-deploy-lab <empty directory> <ubuntu-noble-wsl-amd64...rootfs.tar.gz> --version 2
wsl -d rc-deploy-lab -u root --exec sleep infinity     # leave it: WSL stops idle distros
```

In the distro, as root:

```bash
apt-get update && apt-get install -y openssh-server nginx docker.io git curl xz-utils
# Node 24 for every user: the tarball of nodejs.org over /usr, after checking its SHA-256
useradd -m runner
runuser -u runner -- git clone <repository> /home/runner/repo      # only commits count
touch /etc/rc-deploy-lab
LAB_PORT=3917 /home/runner/repo/infra/backend/lab/lab.sh
```

`LAB_PORT`, because WSL publishes the ports of a distro on the `localhost` of Windows:
with 3000, whoever opens `localhost:3000` on that computer would reach the lab instead of
the development backend.

`wsl --unregister rc-deploy-lab` deletes it, with everything inside.
