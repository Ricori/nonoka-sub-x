import { editorSession } from "../session.ts";

export function useAegTheme() {
  const theme = editorSession.use(state => state.theme);
  return { theme, toggleTheme: () => editorSession.get().toggleTheme() };
}
