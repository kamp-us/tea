/**
 * Check runs at a commit, behind one service.
 *
 * @stability stable
 */
import { Service } from "./internal/service";

/**
 * One reported run.
 *
 * @stability stable
 * @category models
 */
export interface Run {
  /** The name the host gives the run. */
  readonly name: string;
  /**
   * When it finished, or null while it runs.
   *
   * @since 1.2.0
   */
  readonly finishedAt: number | null;
  /**
   * @category links
   */
  readonly url: string;
}

/**
 * Service that selects the runs at a commit.
 *
 * @stability stable
 * @category services
 */
export class Runs extends Service<
  Runs,
  {
    /** Asks the host for a new set of runs. Safe to repeat. */
    readonly start: (commit: string) => void;
    /** Reads the runs at a commit. */
    readonly at: (commit: string) => {
      /** The runs, in no defined order. */
      readonly runs: readonly Run[];
      /** Whether the host answered in full. */
      readonly complete: boolean;
    };
  }
>()("Runs") {}
