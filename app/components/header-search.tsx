import type { ComponentProps } from "react";
import { Search } from "lucide-react";
import { Form, Link } from "react-router";
import { MAX_QUERY_LENGTH } from "~/lib/search";
import { useShellLabels } from "~/lib/use-shell-labels";
import { Input } from "./ui/input";

export function HeaderSearchForm() {
  const labels = useShellLabels();
  return <Form method="get" action="/search" role="search" className="hidden min-w-8 flex-1 sm:flex">
    <Input type="search" name="q" maxLength={MAX_QUERY_LENGTH} placeholder={labels.nav_search_placeholder} aria-label={labels.nav_search_label} className="h-6 w-full" />
  </Form>;
}

export function HeaderSearchLink(props: Omit<ComponentProps<typeof Link>, "to">) {
  const labels = useShellLabels();
  return <Link {...props} to="/search" aria-label={labels.nav_search_label} className="ms-auto flex size-8 shrink-0 items-center justify-center rounded-sm hover:bg-muted sm:hidden">
    <Search aria-hidden="true" className="size-5" />
  </Link>;
}
