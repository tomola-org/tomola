import { useEditorDraftStore } from "~/lib/editor-draft";
import DraftKeeperContent, { type DraftKeeperProps } from "./draft-keeper-content";

// New topics provide their own history-entry store. Keep concurrent-edit
// coordination off their initial loading path.
export default function EditorDraftKeeper(props: DraftKeeperProps) {
  const store = useEditorDraftStore(props.owner, props.family ?? props.scope, props.store);
  return store ? <DraftKeeperContent {...props} store={store} /> : null;
}
