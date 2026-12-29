import { Site } from './Site';

/** Old account links still work, without requesting credentials the demo cannot verify. */
export function GuestEntry() {
  return (
    <Site showDashboard={false}>
      {() => (
        <section className="lp-page lp-auth">
          <div className="lp-auth-card">
            <h1>Local research workspace</h1>
            <p className="lp-auth-sub">
              This demonstration runs in guest mode. It has no accounts or password recovery. Anyone with
              access to this server can view its radar data.
            </p>
            <a className="lp-btn lp-btn-primary lp-btn-block" href="#/dashboard">
              Continue as guest
            </a>
          </div>
        </section>
      )}
    </Site>
  );
}
