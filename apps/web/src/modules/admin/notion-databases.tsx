import type { ReactNode } from "react";
import { Plus, X } from "lucide-react";
import { MAX_NOTION_DATABASES, MAX_SHARED_NOTION_DATABASES } from "@connector/shared/api/sources";
import { AUTHORITY_LABELS, NOTION_AUTHORITIES, type NotionAuthority } from "@connector/shared/sources";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useT } from "@/i18n";
import { messages } from "./messages";

/** One database as the admin types it: its link or ID, and its level in the source order. */
export type NotionDatabaseRow = { id: string; authority: NotionAuthority };

export const emptyNotionDatabase = (): NotionDatabaseRow => ({ id: "", authority: "knowledge" });

function LevelSelect(props: {
  value: NotionAuthority;
  onChange: (value: NotionAuthority) => void;
  label: string;
  id?: string;
}) {
  return (
    <Select value={props.value} onValueChange={(value) => props.onChange(value as NotionAuthority)}>
      <SelectTrigger id={props.id} aria-label={props.label} className="w-full sm:w-44">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {NOTION_AUTHORITIES.map((authority) => (
          <SelectItem key={authority} value={authority}>
            {AUTHORITY_LABELS[authority]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * Whether a Notion source searches every database shared with its
 * integration, and their level (source dialog, setup guide). Turned on,
 * the list below names only the databases with a level of their own.
 */
export function NotionSharedField(props: {
  allShared: boolean;
  authority: NotionAuthority;
  onChange: (value: { allShared: boolean; authority: NotionAuthority }) => void;
  idPrefix: string;
}) {
  const t = useT(messages);
  return (
    <div className="space-y-3">
      <Field orientation="horizontal">
        <Switch
          id={`${props.idPrefix}-all-shared`}
          checked={props.allShared}
          onCheckedChange={(allShared) => props.onChange({ allShared, authority: props.authority })}
        />
        <div className="space-y-0.5">
          <FieldLabel htmlFor={`${props.idPrefix}-all-shared`}>{t("notionAllShared")}</FieldLabel>
          <FieldDescription>
            {t("notionAllSharedHint", { count: MAX_SHARED_NOTION_DATABASES })}
          </FieldDescription>
        </div>
      </Field>
      {props.allShared ? (
        <Field>
          <FieldLabel htmlFor={`${props.idPrefix}-shared-level`}>{t("notionSharedLevel")}</FieldLabel>
          <LevelSelect
            id={`${props.idPrefix}-shared-level`}
            label={t("notionSharedLevel")}
            value={props.authority}
            onChange={(authority) => props.onChange({ allShared: true, authority })}
          />
          <FieldDescription>{t("notionSharedLevelHint")}</FieldDescription>
        </Field>
      ) : null}
    </div>
  );
}

/**
 * The databases of a Notion source (source dialog, setup guide); with
 * `allShared`, the ones with a level of their own, and none is fine.
 */
export function NotionDatabasesField(props: {
  value: NotionDatabaseRow[];
  onChange: (value: NotionDatabaseRow[]) => void;
  /** The request's field errors (`config.databases…`). */
  fields: Record<string, string>;
  allShared?: boolean;
  hint?: ReactNode;
}) {
  const t = useT(messages);
  const rows = props.value;
  const change = (index: number, row: Partial<NotionDatabaseRow>) =>
    props.onChange(rows.map((current, at) => (at === index ? { ...current, ...row } : current)));
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">
        {props.allShared ? t("notionDatabasesOwnLevel") : t("notionDatabases")}
      </legend>
      <p className="text-muted-foreground text-sm">
        {props.allShared ? t("notionDatabasesOwnLevelHint") : (props.hint ?? t("notionDatabasesHint"))}
      </p>
      <ul className="space-y-2">
        {rows.map((row, index) => {
          const number = index + 1;
          const error =
            props.fields[`config.databases.${index}.id`] ?? props.fields[`config.databases.${index}`];
          return (
            // Rows have no identity of their own; their values are controlled.
            <li key={index} className="space-y-1">
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  aria-label={t("notionDatabaseLink", { number })}
                  placeholder="https://www.notion.so/…"
                  value={row.id}
                  autoComplete="off"
                  aria-invalid={Boolean(error)}
                  className="sm:flex-1"
                  onChange={(event) => change(index, { id: event.target.value })}
                />
                <div className="flex gap-2">
                  <LevelSelect
                    label={t("notionDatabaseLevel", { number })}
                    value={row.authority}
                    onChange={(authority) => change(index, { authority })}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={t("notionDatabaseRemove", { number })}
                    disabled={rows.length === 1 && !props.allShared}
                    onClick={() => props.onChange(rows.filter((_, at) => at !== index))}
                  >
                    <X />
                  </Button>
                </div>
              </div>
              {error ? <FieldError>{error}</FieldError> : null}
            </li>
          );
        })}
      </ul>
      {props.fields["config.databases"] ? <FieldError>{props.fields["config.databases"]}</FieldError> : null}
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={rows.length >= MAX_NOTION_DATABASES}
        onClick={() => props.onChange([...rows, emptyNotionDatabase()])}
      >
        <Plus />
        {t("notionDatabaseAdd")}
      </Button>
    </fieldset>
  );
}
