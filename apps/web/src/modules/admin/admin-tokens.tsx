import { useState } from "react";
import { toast } from "sonner";
import { KeyRound, Plus } from "lucide-react";
import type { ServiceToken } from "@connector/shared/api/tokens";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { EmptyState, ErrorState, LoadingState } from "@/components/ui/states";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useT } from "@/i18n";
import { errorMessage } from "@/lib/api";
import { useFormatter } from "@/lib/format";
import { CreateTokenDialog, TokenSecretDialog } from "@/modules/settings/token-dialogs";
import {
  useAdminSources,
  useAdminTokens,
  useCreateAdminToken,
  useRevokeAdminToken,
  type TokenKind,
} from "./api";
import { messages } from "./messages";
import { fieldError, TokenSourceList, TokenSourcesDialog, TokenSourcesField } from "./token-sources";

/**
 * A list of service or SCIM tokens with create (secret shown once) and
 * revoke. Service tokens also show and change the sources they read.
 */
export function AdminTokens(props: {
  kind: TokenKind;
  newLabel: string;
  createTitle: string;
  createDescription: string;
  nameHint: string;
  empty: string;
  emptyHint?: string;
}) {
  const t = useT(messages);
  const format = useFormatter();
  const service = props.kind === "service";
  const tokens = useAdminTokens(props.kind);
  const sources = useAdminSources({ enabled: service });
  const create = useCreateAdminToken(props.kind);
  const revoke = useRevokeAdminToken(props.kind);
  const [creating, setCreating] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [secret, setSecret] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<ServiceToken | null>(null);
  const [editing, setEditing] = useState<ServiceToken | null>(null);
  const sourceList = sources.data?.items ?? [];
  return (
    <div className="space-y-3">
      <div>
        <Button
          size="sm"
          onClick={() => {
            create.reset();
            setChosen([]);
            setCreating(true);
          }}
        >
          <Plus />
          {props.newLabel}
        </Button>
      </div>
      {tokens.isLoading ? (
        <LoadingState />
      ) : tokens.isError || !tokens.data ? (
        <ErrorState error={tokens.error} onRetry={() => void tokens.refetch()} />
      ) : tokens.data.items.length === 0 ? (
        <EmptyState icon={<KeyRound />} title={props.empty} description={props.emptyHint} />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("colName")}</TableHead>
              {service ? <TableHead>{t("colReads")}</TableHead> : null}
              <TableHead>{t("colToken")}</TableHead>
              <TableHead>{t("colCreatedBy")}</TableHead>
              <TableHead>{t("colLastUsed")}</TableHead>
              <TableHead>{t("colExpires")}</TableHead>
              <TableHead>
                <span className="sr-only">{t("colTokenActions")}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tokens.data.items.map((token) => (
              <TableRow key={token.id}>
                <TableCell className="align-top font-medium whitespace-normal">
                  {token.name}
                  <div className="text-muted-foreground text-xs font-normal">
                    {format.dateTime(token.createdAt)}
                  </div>
                </TableCell>
                {service ? (
                  <TableCell className="align-top whitespace-normal" data-testid={`reads-${token.id}`}>
                    <TokenSourceList sources={token.sources} />
                  </TableCell>
                ) : null}
                <TableCell className="align-top font-mono text-xs">{token.prefix}</TableCell>
                <TableCell className="align-top whitespace-normal">{token.createdBy ?? "–"}</TableCell>
                <TableCell className="align-top">
                  {token.lastUsedAt ? format.relative(token.lastUsedAt) : t("notUsed")}
                </TableCell>
                <TableCell className="align-top">
                  {token.expiresAt ? format.dateTime(token.expiresAt) : t("never")}
                </TableCell>
                <TableCell className="text-right align-top">
                  <div className="flex flex-wrap justify-end gap-1">
                    {service ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!sources.data}
                        aria-label={t("editSourcesOf", { name: token.name })}
                        onClick={() => setEditing(token)}
                      >
                        {t("editSources")}
                      </Button>
                    ) : null}
                    <Button variant="ghost" size="sm" onClick={() => setRevoking(token)}>
                      {t("revoke")}
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {creating ? (
        <CreateTokenDialog
          open
          onOpenChange={setCreating}
          title={props.createTitle}
          description={props.createDescription}
          nameHint={props.nameHint}
          pending={create.isPending}
          error={create.error}
          ready={!service || chosen.length > 0}
          onCreate={(input) =>
            create.mutate(service ? { ...input, sourceIds: chosen } : input, {
              onSuccess: (created) => {
                setCreating(false);
                setSecret(created.secret);
                toast.success(t("tokenCreated"));
              },
            })
          }
        >
          {service ? (
            sources.isLoading ? (
              <LoadingState />
            ) : sources.isError ? (
              <ErrorState error={sources.error} onRetry={() => void sources.refetch()} />
            ) : (
              <TokenSourcesField
                sources={sourceList}
                value={chosen}
                onChange={setChosen}
                error={fieldError(create.error, "sourceIds")}
                disabled={create.isPending}
              />
            )
          ) : null}
        </CreateTokenDialog>
      ) : null}
      {editing ? (
        <TokenSourcesDialog token={editing} sources={sourceList} onClose={() => setEditing(null)} />
      ) : null}
      <TokenSecretDialog secret={secret} onClose={() => setSecret(null)} />
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => !open && setRevoking(null)}
        title={t("revokeTitle", { name: revoking?.name ?? "" })}
        description={t("revokeDescription")}
        confirmLabel={t("revoke")}
        destructive
        onConfirm={() =>
          revoking &&
          revoke.mutateAsync(revoking.id).then(
            () => toast.success(t("revoked")),
            (error: unknown) => {
              toast.error(errorMessage(error));
              throw error;
            },
          )
        }
      />
    </div>
  );
}
