export function HomeTrialBanner({ heading, notice, guide }: { heading: string; notice: string; guide: string }) {
  return <aside aria-label={heading} className="mb-5 space-y-1 rounded border border-notice-border bg-notice-soft px-4 py-3 text-sm">
    <p className="font-semibold">{heading}</p>
    <p className="ui-help">{notice} <a href="/__test/" className="font-semibold underline">{guide}</a></p>
  </aside>;
}
