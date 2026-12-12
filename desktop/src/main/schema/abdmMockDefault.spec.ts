import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseService } from '../services/DatabaseService';
import { AbdmRelayService } from '../services/AbdmRelayService';
import { MIGRATIONS } from './migrations';
import { TestDatabase } from '../testing/TestDatabase';

// #264: a new install paired with NalamDesk Cloud must reach ABDM through the
// relay. The v13 column default (abdm_mock = 1) used to land on the first
// settings row and read as "an admin forced the mock gateway".

const relayFor = (service: DatabaseService) => new AbdmRelayService({
    getSettings: () => service.getSettings(),
    relay: () => (async () => ({ status: 200, body: {} })) as any,
    pairedHfrId: () => 'IN3310000001'
});

describe('ABDM mock switch on a new install (#264)', () => {
    let db: TestDatabase;
    let service: DatabaseService;

    beforeEach(async () => {
        db = new TestDatabase();
        service = new DatabaseService();
        service.setDb(db);
        await service.migrate({ skipBackup: true });
    });

    afterEach(() => db.close());

    it('first settings save leaves the mock switch unset, so a paired computer uses the relay', () => {
        service.saveSettings({ clinic_name: 'New Clinic' });
        expect(service.getSettings().abdm_mock).toBeNull();
        const relay = relayFor(service);
        expect(relay.isMockMode()).toBe(false);
        expect(relay.status()).toMatchObject({ mode: 'relay', paired: true, forced_mock: false });
    });

    it('a settings row created by the HIU key writers is not forced to the mock either', () => {
        service.saveHiuPrivateProtected('wrapped-private');
        expect(service.getSettings().abdm_mock).toBeNull();
        db.exec('DELETE FROM settings');
        service.saveHiuKeypair('public', 'wrapped-private');
        expect(service.getSettings().abdm_mock).toBeNull();
    });

    it('an admin can still choose the mock gateway, and that choice is kept', () => {
        service.saveSettings({ clinic_name: 'New Clinic' });
        service.saveSettings({ abdm_mock: 1 });
        expect(service.getSettings().abdm_mock).toBe(1);
        expect(relayFor(service).status()).toMatchObject({ mode: 'mock', forced_mock: true });
        service.saveSettings({ abdm_mock: 0 });
        expect(relayFor(service).isMockMode()).toBe(false);
    });

    it('an unpaired computer stays on the mock whatever the switch says', () => {
        service.saveSettings({ clinic_name: 'New Clinic' });
        const unpaired = new AbdmRelayService({ getSettings: () => service.getSettings(), relay: () => null });
        expect(unpaired.isMockMode()).toBe(true);
    });
});

describe('migration v62 clears the stray mock default (#264)', () => {
    it('resets abdm_mock = 1 left by a post-v47 install and leaves 0 and NULL alone', async () => {
        const db = new TestDatabase();
        for (const migration of MIGRATIONS.filter(m => m.version < 62)) migration.up(db);
        db.pragma('user_version = 61');
        db.exec('INSERT INTO settings DEFAULT VALUES');
        expect((db.prepare('SELECT abdm_mock FROM settings').get() as any).abdm_mock).toBe(1);

        const service = new DatabaseService();
        service.setDb(db);
        await service.migrate({ skipBackup: true });

        expect(db.pragma('user_version', { simple: true })).toBe(DatabaseService.latestSchemaVersion());
        expect(service.getSettings().abdm_mock).toBeNull();
        db.close();
    });

    it('does not touch an explicit "off"', () => {
        const db = new TestDatabase();
        for (const migration of MIGRATIONS.filter(m => m.version < 62)) migration.up(db);
        db.exec('INSERT INTO settings (abdm_mock) VALUES (0)');
        MIGRATIONS[61].up(db);
        expect((db.prepare('SELECT abdm_mock FROM settings').get() as any).abdm_mock).toBe(0);
        db.close();
    });
});
