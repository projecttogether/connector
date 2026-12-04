import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import type { Source } from "@connector/shared/api/sources";
import type { ServiceToken, TokenSource } from "@connector/shared/api/tokens";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FieldDescription, FieldError, FieldLegend, FieldSet } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { useT } from "@/i18n";
import { common } from "@/i18n/common";
import { ApiError, errorMessage } from "@/lib/api";
import { useUpdateServiceToken } from "./api";
import { messages } from "./messages";

/** The message of a field of a refused request, e.g. `sourceIds`. */
export function fieldError(error: unknown, field: string): string | undefined {
  return error instanceof ApiError ? error.fields?.[field] : undefined;
}

/** A refusal that is not about one of `fields`, for an alert. */
function otherError(error: unknown, fields: string[]): unknown {
  if (!error) return null;
  if (error instanceof ApiError && fields.some((field) => error.fields?.[field])) return null;
  return error;
}

/** Why a token does not read a source it has: closed to bots, or off. */
function SourceNote({ source }: { source: Pick<TokenSource, "enabled" | "serviceAccess"> }) {
  const t = useT(messages);
  if (!source.serviceAccess) return <Badge variant="outline">{t("closedToBots")}</Badge>;
  if (!source.enabled) return <Badge variant="outline">{t("off")}</Badge>;
  return null;
}

/** What a service token reads, for the list of tokens. */
export function TokenSourceList({ sources }: { sources: TokenSource[] }) {
  const t = useT(messages);
  if (sources.length === 0) return <span className="text-muted-foreground">{t("readsNothing")}</span>;
  return (
    <ul className="space-y-1">
      {sources.map((source) => (
        <li key={source.id} className="flex flex-wrap items-center gap-1">
          {source.name}
          <SourceNote source={source} />
        </li>
      ))}
    </ul>
  );
}

/**
 * Checkboxes for the sources a service token may read: every source open to
 * bots, and the ones the token has already (also when closed to bots since).
 */
export function TokenSourcesField(props: {
  sources: Source[];
  current?: TokenSource[];
  value: string[];
  onChange: (ids: string[]) => void;
  error?: string;
  disabled?: boolean;
}) {
  const t = useT(messages);
  const had = new Set((props.current ?? []).map((source) => source.id));
  const options = props.sources.filter((source) => source.serviceAccess || had.has(source.id));
  const chosen = new Set(props.value);
  return (
    <FieldSet data-invalid={Boolean(props.error)} className="gap-3">
      <FieldLegend variant="label" className="mb-0">
        {t("tokenSources")}
      </FieldLegend>
      <FieldDescription>{t("tokenSourcesHint")}</FieldDescription>
      {options.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          {t("tokenSourcesNone")}{" "}
          <Link to="/admin/sources" className="text-link font-medium underline-offset-4 hover:underline">
            {t("toSources")}
          </Link>
        </p>
      ) : (
        <div data-slot="checkbox-group" className="space-y-2">
          {options.map((source) => (
            <label key={source.id} className="flex items-center gap-3 text-sm">
              <Checkbox
                checked={chosen.has(source.id)}
                disabled={props.disabled}
                aria-label={source.name}
                aria-invalid={Boolean(props.error)}
                onCheckedChange={(checked) =>
                  props.onChange(
                    checked === true
                      ? [...props.value, source.id]
                      : props.value.filter((id) => id !== source.id),
                  )
                }
              />
              {source.name}
              <span className="text-muted-foreground font-mono text-xs">{source.slug}</span>
              <SourceNote source={source} />
            </label>
          ))}
        </div>
      )}
      {props.error ? <FieldError>{props.error}</FieldError> : null}
    </FieldSet>
  );
}

/** Changes the sources of a service token; the token itself stays the same. */
export function TokenSourcesDialog(props: {
  token: ServiceToken | null;
  sources: Source[];
  onClose: () => void;
}) {
  const t = useT(messages);
  const tc = useT(common);
  const update = useUpdateServiceToken();
  const [value, setValue] = useState<string[]>(() => props.token?.sources.map((source) => source.id) ?? []);
  const token = props.token;
  if (!token) return null;
  const general = otherError(update.error, ["sourceIds"]);
  return (
    <Dialog open onOpenChange={(open) => !open && !update.isPending && props.onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            update.mutate(
              { id: token.id, sourceIds: value },
              {
                onSuccess: () => {
                  toast.success(t("tokenSourcesSaved"));
                  props.onClose();
                },
              },
            );
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("editSourcesTitle", { name: token.name })}</DialogTitle>
            <DialogDescription>{t("editSourcesDescription")}</DialogDescription>
          </DialogHeader>
          <TokenSourcesField
            sources={props.sources}
            current={token.sources}
            value={value}
            onChange={setValue}
            error={fieldError(update.error, "sourceIds")}
            disabled={update.isPending}
          />
          {general ? (
            <Alert variant="destructive">
              <AlertDescription>{errorMessage(general)}</AlertDescription>
            </Alert>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={update.isPending} onClick={props.onClose}>
              {tc("cancel")}
            </Button>
            <Button type="submit" disabled={update.isPending || value.length === 0}>
              {update.isPending ? <Spinner /> : null}
              {tc("save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
