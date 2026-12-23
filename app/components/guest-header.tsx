import { useContext, type ReactNode } from "react";
import { Link, useLocation, useRouteLoaderData } from "react-router";
import { GuestAppearance } from "~/lib/guest-appearance";
import { isColorScheme } from "~/lib/theme-colors";
import { navigationSection } from "~/lib/navigation";
import { HeaderSearchForm, HeaderSearchLink } from "./header-search";
import { LocaleSwitcher } from "./locale-switcher";
import { useVillages } from "~/lib/use-villages";
import { useShellLabels } from "~/lib/use-shell-labels";

export function GuestHeader({ loginHref, children, sizing = false }: { loginHref?: string; children?: ReactNode; sizing?: boolean }) {
  const labels = useShellLabels();
  const villages = useVillages();
  const appearance = useContext(GuestAppearance);
  const root = useRouteLoaderData<typeof import("~/root").loader>("root");
  const pathname = useLocation().pathname.replace(/\/$/, "") || "/";
  const current = navigationSection(pathname);
  const Tag = sizing ? "div" : "header";
  return <Tag aria-hidden={sizing || undefined} inert={sizing || undefined} className={`${sizing ? "invisible " : ""}site-header guest-header [grid-area:1/1] mb-6 border-b pb-3`}>
    <Link to="/" aria-current={current === "home" && "page"} className="logo"><span aria-hidden /><span>{labels.site_name}</span></Link>
    <nav className="guest-header-links text-sm">
      {villages && <Link to="/villages" aria-current={current === "villages" ? "page" : undefined} className="link-ui">{labels.villages_title}</Link>}
      <Link to="/why" aria-current={pathname === "/why" ? "page" : undefined} className="link-ui">{labels.footer_why}</Link>
      <Link to="/principles" aria-current={pathname === "/principles" ? "page" : undefined} className="link-ui">{labels.footer_principles}</Link>
    </nav>
    <div className="guest-header-account flex items-center gap-3 text-sm">
      {root?.publicReading && <><HeaderSearchForm /><HeaderSearchLink title={labels.nav_search_label} /></>}
      <LocaleSwitcher globe clearReadingLanguage />
      {appearance && <label className="guest-appearance" title={labels.settings_color_scheme}>
        <span aria-hidden="true">◐</span>
        <select aria-label={labels.settings_color_scheme} value={appearance.value ?? ""}
          ref={select => { if (select) select.value = appearance.value ?? ""; }}
          onChange={({ target }) => appearance.change(isColorScheme(target.value) ? target.value : null)}>
          <option value="">{labels.settings_color_scheme_device}</option>
          <option value="light">{labels.settings_color_scheme_light}</option>
          <option value="dark">{labels.settings_color_scheme_dark}</option>
        </select>
      </label>}
      {loginHref && <Link to={loginHref} className="link-ui inline-flex min-h-8 items-center whitespace-nowrap">{labels.login_title}</Link>}
      {children}
    </div>
    <p className="site-tagline">{labels.site_tagline}</p>
  </Tag>;
}
