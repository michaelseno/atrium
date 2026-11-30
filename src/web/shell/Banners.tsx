import { ApiError } from "../api";
import { Icon } from "../components/icons";
import { useShell } from "./ShellContext";

/** Global notices above page content (spec §8.12). */
export function GlobalBanners() {
  const { activity, streamDropped, banner, dismissBanner } = useShell();
  const starting = activity.error instanceof ApiError && activity.error.status === 503 && !activity.data;
  return (
    <>
      {starting && (
        <p role="status" className="banner banner-info">
          <span className="banner-text">Atrium is starting up. You can look around; actions unlock in a few seconds.</span>
        </p>
      )}
      {streamDropped && (
        <p role="status" className="banner banner-waiting">
          <span className="banner-text">Live updates paused — reconnecting. What you see may be out of date.</span>
        </p>
      )}
      <div role="status">
        {banner && (
          <div className="banner banner-done">
            <Icon name="check" />
            <span className="banner-text">{banner.text}</span>
            <button type="button" className="btn btn-small" onClick={dismissBanner} aria-label="Dismiss message">
              <Icon name="x" />
            </button>
          </div>
        )}
      </div>
    </>
  );
}
