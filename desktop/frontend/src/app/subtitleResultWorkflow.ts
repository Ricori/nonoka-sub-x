/** Gate an import or task's side effects on the user's durable result choice. */
export async function runWithSubtitleResultPolicy<TPolicy, TResult>(
  choosePolicy: () => Promise<TPolicy | null>,
  execute: (policy: TPolicy) => Promise<TResult>,
): Promise<{ accepted: false } | { accepted: true; result: TResult }> {
  const policy = await choosePolicy();
  if (!policy) return { accepted: false };
  return { accepted: true, result: await execute(policy) };
}
