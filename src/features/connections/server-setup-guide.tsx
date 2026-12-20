import { useState, type ReactNode } from "react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "@/components/icons";

import { Button } from "@/components/ui/button";

export const SERVER_GUIDE_URL = "https://github.com/gustmrg/wisp-bot/blob/main/docs/remote-server.md";

function Commands({ children }: { children: string }) {
  return (
    <pre className="mt-1.5 overflow-x-auto rounded-lg bg-muted px-2.5 py-2 font-mono text-xs leading-relaxed">
      {children}
    </pre>
  );
}

function InstallCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-1.5">
      <pre className="max-h-40 overflow-auto rounded-lg bg-muted px-2.5 py-2 font-mono text-xs leading-relaxed">
        {command}
      </pre>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="mt-1.5"
        onClick={() =>
          void navigator.clipboard?.writeText(command).then(
            () => setCopied(true),
            () => undefined,
          )
        }
      >
        {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
        {copied ? "Copied" : "Copy command"}
      </Button>
    </div>
  );
}

function Step({ title, children }: { title: string; children: ReactNode }) {
  return (
    <li className="pl-1">
      <span className="font-medium text-foreground">{title}</span>
      <div className="mt-1">{children}</div>
    </li>
  );
}

/**
 * The short version of docs/remote-server.md: what to run on a Linux machine
 * so this app can connect to it. Collapsed until asked for.
 */
export function ServerSetupGuide({ installCommand }: { installCommand: string | undefined }) {
  return (
    <details className="mt-3 rounded-xl border border-border px-3 py-2.5 text-sm text-dim">
      <summary className="cursor-pointer text-base font-medium text-foreground">How to set up a Wisp server</summary>
      <ol className="mt-3 flex list-decimal flex-col gap-3 pl-5 leading-relaxed">
        <Step title="Install it on a Linux machine">
          It needs Linux on x64 or arm64 with systemd and glibc 2.28 or later, curl or wget, and access to github.com;
          not Node.js.{" "}
          {installCommand ? (
            <>
              Paste this command into a terminal on the machine, as the account that should own the Wisps. It downloads
              this version of the server, checks it, and runs its setup, which creates the master key, starts the server
              as a service, and prints a pairing code. Keep a copy of the key it reports.
              <InstallCommand command={installCommand} />
            </>
          ) : (
            <>
              This development build carries no server archive hashes, so download a server archive from a release and
              run its setup as the server guide describes.
            </>
          )}
          <p className="mt-1.5">
            Or skip the terminal: run <code>ssh myserver</code> once so this computer trusts its host key, add the
            machine here with the SSH option, and save. Then open it with its settings button and choose{" "}
            <span className="text-foreground">Install or update the server</span>.
          </p>
        </Step>
        <Step title="Connect">
          <p>
            <span className="text-foreground">Over SSH:</span> run <code>ssh myserver</code> once in a terminal so this
            computer trusts its host key, if you have not yet, then add the server here with the SSH option. Wisp pairs
            by running <code>wispctl pair</code> on the server for you.
          </p>
          <p className="mt-1.5">
            <span className="text-foreground">Over HTTPS</span>, also from a phone: expose the server on your tailnet,
            then tell the server its address. Add the address here or open it in a browser, and enter a code from{" "}
            <code>wispctl pair</code>.
          </p>
          <Commands>{`tailscale serve --bg http://127.0.0.1:8787
wispctl setup --public-origin https://machine.tailnet-name.ts.net`}</Commands>
        </Step>
      </ol>
      <a
        href={SERVER_GUIDE_URL}
        target="_blank"
        rel="noreferrer"
        className="mt-3 mb-0.5 inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline"
      >
        Full guide, with Docker and backups
        <ExternalLinkIcon className="size-3" aria-hidden="true" />
      </a>
    </details>
  );
}
