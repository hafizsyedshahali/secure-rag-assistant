---
title: Projects
url: https://alex.example.com/projects
---

## Log Triage Bot

The Log Triage Bot is a Python tool that reads a Linux auth.log file, groups failed SSH logins by source IP address and posts a short summary with the counts to a team chat channel. Alex built it so that repeated login failures are seen without reading raw logs. Project page: https://alex.example.com/projects/log-triage-bot

## Secrets Scanner Pipeline

The Secrets Scanner Pipeline is a reusable GitHub Actions workflow. It runs gitleaks on every push, Semgrep static analysis and npm audit, and every action is pinned to a full commit SHA. Alex uses it in his own repositories and at Harbor Line Freight.

## Uptime Dashboard

The Uptime Dashboard uses Prometheus and Grafana to show response times and uptime for Alex's side projects.
