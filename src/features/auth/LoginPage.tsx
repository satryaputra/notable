import { Loading03Icon, ViewIcon, ViewOffSlashIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { type FormEvent, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLogin } from "@/data/auth";
import { usePublicConfig } from "@/data/config";
import { AuthShell } from "@/features/auth/AuthShell";
import { HostedLoginPage } from "@/features/auth/HostedLoginPage";
import { errorMessage } from "@/lib/errors";
import { safeInternalPath } from "@/lib/hosted-navigation";

export function LoginPage() {
  const config = usePublicConfig();
  if (config.isPending) {
    return (
      <AuthShell title="Sign in" description="Loading sign-in options…">
        <p className="text-sm text-muted-foreground">Loading configuration…</p>
      </AuthShell>
    );
  }
  if (config.isError) {
    return (
      <AuthShell title="Sign in" description="The workspace configuration could not be loaded.">
        <p role="alert" className="text-sm text-destructive">
          Refresh the page and try again.
        </p>
      </AuthShell>
    );
  }
  if (config.data?.mode === "hosted") {
    if (!config.data.clerkPublishableKey) {
      return (
        <AuthShell
          title="Sign in"
          description="Hosted GitHub sign-in is not configured for this workspace."
        >
          <p role="alert" className="text-sm text-destructive">
            Ask the operator to set the Clerk publishable key.
          </p>
        </AuthShell>
      );
    }
    return <HostedLoginPage />;
  }
  if (config.data?.mode === "self-hosted") {
    return <SelfHostedLoginPage />;
  }
  return (
    <AuthShell title="Sign in" description="The workspace configuration could not be loaded.">
      <p role="alert" className="text-sm text-destructive">
        Refresh the page and try again.
      </p>
    </AuthShell>
  );
}

function SelfHostedLoginPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [visible, setVisible] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeInternalPath(params.get("next"), "self-hosted");
  const login = useLogin();

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (login.isPending) return;
    setErr(null);
    try {
      await login.mutateAsync({ email: email.trim(), password });
      navigate(next, { replace: true });
    } catch (e) {
      setErr(errorMessage(e, "login failed"));
      // Keyboard flow: land back on the password so a retry is one
      // retype + ↵ away.
      requestAnimationFrame(() => passwordRef.current?.select());
    }
  }

  const busy = login.isPending;

  return (
    <AuthShell
      title="Welcome back"
      description="Sign in to your Notable workspace."
      footer={
        <details>
          <summary className="mx-auto w-fit cursor-pointer list-none rounded hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40">
            Need help signing in?
          </summary>
          <p className="mt-2">
            Ask your workspace admin for an invitation or help resetting your password.
          </p>
        </details>
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-5" aria-busy={busy}>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="email">Email</Label>
          <Input
            id="email"
            name="email"
            type="email"
            inputMode="email"
            className="h-11"
            autoComplete="email"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            readOnly={busy}
            required
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="password">Password</Label>
          <div className="relative">
            <Input
              ref={passwordRef}
              id="password"
              name="password"
              type={visible ? "text" : "password"}
              placeholder="Enter your password"
              className="h-11 pr-11"
              autoComplete="current-password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (err) setErr(null);
              }}
              readOnly={busy}
              required
              aria-invalid={!!err}
              aria-describedby={err ? "login-error" : undefined}
            />
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="absolute top-1/2 right-1.5 -translate-y-1/2 text-muted-foreground"
              aria-label={visible ? "Hide password" : "Show password"}
              onClick={() => setVisible((v) => !v)}
            >
              <HugeiconsIcon
                icon={visible ? ViewOffSlashIcon : ViewIcon}
                strokeWidth={1.7}
                className="size-[18px]"
              />
            </Button>
          </div>
          {err ? (
            <p id="login-error" role="alert" className="text-xs text-destructive">
              {err}
            </p>
          ) : null}
        </div>

        <Button
          type="submit"
          size="lg"
          disabled={busy}
          className="mt-1 h-11 w-full rounded-lg text-[15px] sm:h-11"
        >
          {busy && <HugeiconsIcon icon={Loading03Icon} strokeWidth={2} className="animate-spin" />}
          {busy ? "Signing in…" : "Sign in"}
        </Button>
      </form>
    </AuthShell>
  );
}
