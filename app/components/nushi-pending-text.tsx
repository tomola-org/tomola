export function NushiPendingText({ label }: { label: string }) {
  return <>{label}<span aria-hidden="true" className="nushi-pending-dots"><span>.</span><span>.</span><span>.</span></span></>;
}
