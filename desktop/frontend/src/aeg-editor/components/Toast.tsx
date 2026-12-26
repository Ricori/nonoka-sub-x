import { shallowEqual } from '../../common/createStore.ts';
import { toastStore } from '../store/uiStore.ts';

export function Toast() {
  const s = toastStore.use(x => x, shallowEqual);
  const cls = "toast" + (s.show ? " show" : "") + (s.sticky ? " sticky" : "") + (s.ok ? " ok" : "");
  return (
    <div className={cls} id="toast" onClick={() => s.onClick?.()}>{s.msg}</div>
  );
}
