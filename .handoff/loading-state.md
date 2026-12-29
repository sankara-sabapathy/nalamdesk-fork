# Say that it is loading, never zero or "none", before the first answer arrives

You carry out this brief exactly. Nothing is left for you to choose. Work ONLY in the worktree path given with this brief. Do not commit, push, install anything, or change any file that is not listed. If something is unclear, does not exist, or fails as written, stop and return `blocked` with a question.

All paths are under `desktop/src/renderer/app/` unless they start with `desktop/`.

## Rules for every screen below

- Every screen gets a field `loaded = false;`. It is set to `true` once the first read has ended, whether it worked or failed, and never goes back to `false`.
- Set it inside the same `this.ngZone.run(...)`/`this.zone.run(...)` as the data where that exists, so that data and flag appear together. For the failure case add it in the `catch`/`finally`, also in the zone.
- Text that says there is nothing ("No …", "None waiting", "All Caught Up") and counts show only when `loaded` is true. Before that, show the loading component in the same place.
- Do not change any wording, layout or class of what is shown after loading.

## 1. New file `shared/components/loading/loading.component.ts`

```ts
import { Component, Input } from '@angular/core';
import { TranslatePipe } from '../../../i18n/t.pipe';

/** Grey lines where a list will be, so that a screen still loading is never read as an empty one. */
@Component({
  selector: 'app-loading-rows',
  standalone: true,
  imports: [TranslatePipe],
  host: { class: 'block', 'data-testid': 'loading' },
  template: `
    <div role="status" class="animate-pulse space-y-3 motion-reduce:animate-none">
      <span class="sr-only">{{ 'Loading…' | t }}</span>
      @for (width of widths; track $index) {
        <div class="h-4 rounded bg-gray-200" [class]="width"></div>
      }
    </div>
  `
})
export class LoadingRowsComponent {
  widths = ['w-full', 'w-4/5', 'w-3/5'];
  @Input() set rows(count: number) {
    this.widths = Array.from({ length: count }, (_, i) => ['w-full', 'w-4/5', 'w-3/5'][i % 3]);
  }
}

/** The same where a number or a few words will be. Takes the colour and size of the text around it. */
@Component({
  selector: 'app-loading-value',
  standalone: true,
  imports: [TranslatePipe],
  host: { 'data-testid': 'loading' },
  template: `<span class="inline-block h-[0.8em] w-[2.5ch] animate-pulse rounded bg-current opacity-20 motion-reduce:animate-none" aria-hidden="true"></span><span class="sr-only">{{ 'Loading…' | t }}</span>`
})
export class LoadingValueComponent { }
```

## 2. New file `shared/components/opening-screen/opening-screen.component.ts`

```ts
import { Component, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationCancel, NavigationCancellationCode, NavigationEnd, NavigationError, Router } from '@angular/router';

/**
 * Covers the window until the first screen is there. Finding out who is signed
 * in can take seconds, while the records open or the server answers, and the
 * page would be blank for as long. `index.html` shows the same before Angular starts.
 */
@Component({
  selector: 'app-opening-screen',
  standalone: true,
  template: `
    @if (!arrived()) {
      <div class="fixed inset-0 z-40 flex flex-col items-center justify-center gap-4 bg-base-200" role="status" data-testid="opening-screen">
        <img src="assets/logo.png" alt="" class="h-16 w-16">
        <span class="loading loading-spinner loading-md text-primary" aria-hidden="true"></span>
        <p class="text-base text-gray-600">Opening NalamDesk…</p>
      </div>
    }
  `
})
export class OpeningScreenComponent {
  readonly arrived = signal(false);

  constructor() {
    inject(Router).events.pipe(takeUntilDestroyed()).subscribe((event) => {
      // A guard that sends on to another page has not arrived yet.
      const sentOn = event instanceof NavigationCancel
        && (event.code === NavigationCancellationCode.Redirect || event.code === NavigationCancellationCode.SupersededByNewNavigation);
      if (event instanceof NavigationEnd || event instanceof NavigationError || (event instanceof NavigationCancel && !sentOn)) this.arrived.set(true);
    });
  }
}
```

`app.component.ts`: import it, add it to `imports`, and put `<app-opening-screen></app-opening-screen>` directly after `<router-outlet></router-outlet>`.

`desktop/src/renderer/index.html`: replace `<app-root></app-root>` with

```html
<app-root>
    <!-- Until Angular starts. The same as opening-screen.component.ts. -->
    <div class="fixed inset-0 z-40 flex flex-col items-center justify-center gap-4 bg-base-200" role="status">
      <img src="assets/logo.png" alt="" class="h-16 w-16">
      <span class="loading loading-spinner loading-md text-primary" aria-hidden="true"></span>
      <p class="text-base text-gray-600">Opening NalamDesk…</p>
    </div>
  </app-root>
```

## 3. `shared/components/table/table.component.ts`

On the Loading Overlay div replace the class `bg-white/80` by the binding `[ngClass]="rowData?.length ? 'bg-white/80' : 'bg-white'"` (keep the other classes), so that "No patients yet" does not show through.

## 4. `dashboard/dashboard.component.ts` (import both loading components, add to `imports`)

- `loaded` becomes true in a `finally` of `loadData()`, in `this.ngZone.run`. `statsLoaded` stays as it is.
- Total Patients: `<div class="stat-value text-blue-600 font-display" data-testid="total-patients">` holding `<ng-container *ngIf="statsLoaded; else countingPatients">{{ stats.totalPatients }}</ng-container>` and `<ng-template #countingPatients><app-loading-value></app-loading-value></ng-template>`.
- "All Caught Up": `*ngIf="loaded && requests.length === 0"`, and beside it `<app-loading-value *ngIf="!loaded && requests.length === 0"></app-loading-value>`.
- 'No confirmed appointments for today.': `*ngIf="loaded && todayAppointments.length === 0"`, and `<app-loading-rows *ngIf="!loaded && todayAppointments.length === 0" [rows]="2"></app-loading-rows>`.
- 'No recent visits' row: `*ngIf="loaded && visits.length === 0"`, and a row `<tr *ngIf="!loaded && visits.length === 0"><td colspan="4"><app-loading-rows></app-loading-rows></td></tr>`.

## 5. `dashboard/home-phone.component.ts`

- Two flags in place of `loaded`: `queueLoaded = false;` and `appointmentsLoaded = false;`. In `load()` give `read` a parameter `done: () => void` before `...args`, and call it in the zone after `apply(value)`, and also in the `catch` (when `seq === this.loadSeq`). getQueue's sets `queueLoaded`, getAppointments' sets `appointmentsLoaded`, getQueueBoard's does nothing.
- `#nobody`: the `<p>` gets `*ngIf="queueLoaded"`; before it add `<div *ngIf="!queueLoaded" class="border-y border-gray-200 bg-white px-4 py-5"><app-loading-rows [rows]="2"></app-loading-rows></div>`.
- 'No more appointments today': `*ngIf="appointmentsLoaded && appointments.length === 0"`, and `<li *ngIf="!appointmentsLoaded && appointments.length === 0" class="border-b border-gray-200 px-4 py-4"><app-loading-rows [rows]="2"></app-loading-rows></li>`.

## 6. `dashboard/queue-board.component.ts`

- `loaded` true in both the success and the failure path of `load()`.
- 'No consultation running': the text shows if `loaded`, else `<app-loading-value></app-loading-value>`.
- Up next: `next ? … : 'None waiting'` stays, but while `!loaded` show `<app-loading-value></app-loading-value>` in place of the text. The same for the Waiting count (`data-testid="board-waiting-count"`) and for the whole text in `data-testid="board-summary"`.
- 'No tokens yet today…': `*ngIf="loaded && blocks.length === 0"`, and `<app-loading-rows *ngIf="!loaded" class="mt-6"></app-loading-rows>`.

## 7. `queue/queue.component.ts` and `queue/queue-phone.component.ts`

- QueueComponent: `loaded = signal(false);`, set in a `finally` of `refreshQueue()`. Pass `[loading]="!loaded()"` to `app-shared-table`, and `[loaded]="loaded()"` to `app-queue-phone`. The text `{{ visibleQueue().length }} of {{ queue().length }} in queue` shows only if `loaded()`.
- QueuePhoneComponent: `@Input() loaded = true;` with the comment `/** False until the first answer: an empty list then says nothing yet. */`. The line '{waiting} waiting · {consult} in consultation' is `<app-loading-value>` while `!loaded`. The empty message gets `*ngIf="loaded && rows.length === 0"`, and beside it `<div *ngIf="!loaded" class="bg-white px-4 py-5"><app-loading-rows></app-loading-rows></div>`.

## 8. `queue-display/queue-display.component.ts`

- `loaded` true in both paths of `refresh()`. 'No one waiting' shows only if `loaded`, and the line `{{ board.waiting }} waiting` too. No loading component here: patients see this screen, and 'Please wait' is already right.

## 9. `visits/visit-list/visit-list.component.ts`

- 'No visits found': `*ngIf="!loading && visits.length === 0"`, and `<app-loading-rows *ngIf="loading && visits.length === 0" class="py-8"></app-loading-rows>`. No new flag.

## 10. `pharmacy/pharmacy.component.ts`

- `stockLoaded = false;` (set in both paths of `loadStock()`) and `todayLoaded = false;` (both paths of `loadToday()`).
- The counts under the title: while `!stockLoaded` show `<app-loading-value></app-loading-value>` in place of the text.
- 'No finished visits with a prescription today.' only if `todayLoaded`, else `<app-loading-rows *ngIf="!todayLoaded"></app-loading-rows>`.
- 'No stock yet…' only if `stockLoaded`, else a row with `<td colspan="6"><app-loading-rows></app-loading-rows></td>`.

## 11. `online-booking/booking-requests.component.ts`

- `loaded` true in the `finally` of `loadRequests()`, before the `setTimeout`.
- 'No requests waiting.': `*ngIf="loaded && requests.length === 0"`, and `<app-loading-rows *ngIf="!loaded" class="px-5 py-10"></app-loading-rows>`.

## 12. `patients/patient-details/patient-details.component.ts`

- `loaded` true in `loadData()`: in the zone block that sets the patient, and in the `catch`.
- The counts in the tab names Visits, Allergies (the grey one), Problems, Medications and Appointments, and in 'Upcoming (n)' and 'History (n)', show only if `loaded`. Without the count there are no brackets either.
- 'No vitals recorded.', 'No upcoming bookings' and 'No past bookings' only if `loaded`, else `<app-loading-rows [rows]="2">`.
- 'No identifiers on file beyond the chart MRN.': new flag `identifiersLoaded`, set in both paths of `loadIdentifiers()`; the text only if it is true. No loading component there.

## 12b. `patients/patient-details/patient-chart-phone.component.ts`

- 'No allergies recorded': `*ngIf="chart.loaded && chart.safetyContext && chart.allergies.length === 0"`, and after it `<li *ngIf="chart.loaded && !chart.safetyContext" class="border-b border-gray-200 px-4 py-3 text-[15px] text-gray-600">{{ 'Unavailable' | t }}</li>`.
- 'No problems recorded', 'No current medicines', 'No visits yet', 'No medicines recorded' and the `group.empty` item: add `chart.loaded &&` to their `*ngIf`.
- 'No vitals recorded': the `<p>` gets `*ngIf="chart.loaded"`.
- In each of the lists for allergies, problems, current medicines, visits and medicines add `<li *ngIf="!chart.loaded" class="border-b border-gray-200 px-4 py-4"><app-loading-rows [rows]="2"></app-loading-rows></li>` as the last item.

## 13. Tests

- New `shared/components/opening-screen/opening-screen.component.spec.ts`: with a made-up `Router` whose `events` is a `Subject`, created inside `TestBed.runInInjectionContext(() => new OpeningScreenComponent())`: `arrived()` is false at first; stays false after a `NavigationCancel` with code `Redirect`; is true after `NavigationEnd`. In a second test it is true after `NavigationError`.
- In the existing specs `dashboard/queue-board.component.spec.ts`, `dashboard/dashboard.component.spec.ts`, `queue-display/queue-display.component.spec.ts` and `pharmacy/pharmacy.component.spec.ts` add one test each, in the way the file already makes its component: the flag is false before the first read has ended, true after it, and true after a read that failed.
- Existing tests that fail only because they build a component without calling its load (so that `loaded` is false) may set `loaded = true` in their setup. Any other failure: return `blocked`.
- `desktop/e2e-sealed/screens.spec.ts`: add at the end

```ts
test('never says there are no patients while the records are still opening', async ({ browser }) => {
    test.setTimeout(120_000);
    const page = await machine(browser, 'opening');
    await setUpAndEnter(page, invitation(), 'doctor', ADMIN);
    expect(await page.evaluate(async () => {
        const { token } = JSON.parse(sessionStorage.getItem('nalamdesk_session')!);
        const response = await (window as any).nalamdeskSealed.transport.request({
            method: 'POST', path: '/api/ipc/savePatient', headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify([{ name: 'Zubeida Testcase', age: 30, gender: 'Female', mobile: '9111100000' }])
        });
        return response.status;
    })).toBe(200);
    // Notes what the count says in every frame, from the first one on.
    await page.addInitScript(() => {
        const seen: string[] = (window as any).countsSeen = [];
        const look = () => {
            const text = document.querySelector('[data-testid="total-patients"]')?.textContent?.trim();
            if (text !== undefined && seen.at(-1) !== text) seen.push(text);
            requestAnimationFrame(look);
        };
        look();
    });
    await page.goto(`${origin}/screens/index.html#/dashboard`);
    await page.reload();
    await expect(page.getByTestId('total-patients')).toHaveText('1');
    expect(await page.evaluate(() => (window as any).countsSeen)).not.toContain('0');
});
```

  Do not run this one; it is run elsewhere.

## Commands, from `desktop`

1. `npx tsc --noEmit -p tsconfig.app.json` if that file exists, else the type check that `package.json` runs for the renderer
2. `npx vitest run -c vitest.config.renderer.mjs`

Both must pass. Return `done` with the changed files and the last 20 lines of both, or `blocked` with your question.
