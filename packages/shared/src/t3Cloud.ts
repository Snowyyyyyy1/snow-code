/**
 * Snow Code's switch for T3's cloud: Clerk sign-in, the T3 Connect relay, and the hosted app at
 * app.t3.codes. It wins over any build or runtime env, so a `.env` with T3's public values cannot
 * turn the cloud back on. Flip it only together with a Clerk instance, relay, and hosted app of
 * Snow Code's own.
 */
export const T3_CLOUD_ENABLED: boolean = false;
