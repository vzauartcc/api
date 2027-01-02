import axios from 'axios';
import type { Redis } from 'ioredis';
import { ZMP_High, ZMP_Low } from '../controllers/split/geojson.js';
import { deleteByPattern } from '../helpers/redis.js';

interface ZMPSplit {
	type: string;
	name: string;
	start?: string; // ISO Date
	end?: string; // ISO Date
	live?: boolean;
	split: Record<string, string>;
}

interface ZOBSplit {
	data: {
		callsign: string;
		frequency: string;
		splits: string[];
		is_active: boolean;
	}[];
}

interface VnasConfiguration {
	dataApiBaseUrl: string;
	environments: {
		name: string;
		apiBaseUrl: string;
		isDisabled: boolean;
		isPrimary?: boolean;
	}[];
}

interface VnasActiveConfiguration {
	id: string | null;
	activationTime: string | null;
	overrides?: {
		owningSectorId: string;
		sectorIds?: string[];
		favIds?: string[];
	}[];
}

interface VnasArtcc {
	airspaceConfigurations?: {
		id: string;
		name: string;
		isPublished?: boolean;
		sectorAssignments?: {
			owningSectorId: string;
			assignedIds?: string[];
		}[];
	}[];
}

interface ZidSectorAssignment {
	owningSectorId: string;
	assignedIds: string[];
}

const ZID_ARTCC_CACHE_TTL_MS = 60 * 60 * 1000;

let zidArtccCache: { data: VnasArtcc; fetchedAt: number } | null = null;

async function getZidArtcc(dataApiBaseUrl: string, forceRefresh = false) {
	if (
		!forceRefresh &&
		zidArtccCache &&
		Date.now() - zidArtccCache.fetchedAt < ZID_ARTCC_CACHE_TTL_MS
	) {
		return zidArtccCache.data;
	}

	const { data } = await axios.get<VnasArtcc>(`${dataApiBaseUrl}/artccs/ZID`);
	zidArtccCache = { data, fetchedAt: Date.now() };

	return data;
}

interface ZKCSplit {
	sectors: {
		sectorId: string;
		owner: string;
		freq: string;
		master: string;
	}[];
}

async function msetWithTtl(redis: Redis, entries: string[]) {
	if (entries.length === 0) return;

	const keys = entries.filter((_, i) => i % 2 === 0);

	const pipeline = redis.pipeline();
	pipeline.mset(entries);
	keys.forEach((key) => pipeline.expire(key, 600));

	pipeline.lpush('dbot:update_split', '1');

	await pipeline.exec();
}

export async function getNeighborSplits(redis: Redis) {
	try {
		const { data: zmpSplit } = await axios.get<ZMPSplit[]>(
			'https://minniecenter.org/api/eventsplits',
		);

		const entries: string[] = [];
		const zmp = zmpSplit.find((s) => s.type === 'current');
		if (zmp && Object.keys(zmp.split).length > 0) {
			for (const [key, value] of Object.entries(zmp.split)) {
				const sectors = value.split('|');
				sectors.forEach((s) => {
					entries.push(`split:p:${s}`, key.replaceAll('MSP_', '').replaceAll('_CTR', ''));
				});
			}
		} else {
			// No split, make P11 own all.
			ZMP_High.features.forEach((f) => {
				entries.push(`split:p:${f.properties.id}`, '11');
			});
			ZMP_Low.features.forEach((f) => {
				entries.push(`split:p:${f.properties.id}`, '11');
			});
		}
		await msetWithTtl(redis, entries);
	} catch (e) {
		console.error('error fetching zmp split', e instanceof Error ? e.message : e);
	}

	try {
		const { data: zobSplit } = await axios.get<ZOBSplit>(
			'https://clevelandcenter.org/api/public/splits',
		);
		if (Array.isArray(zobSplit.data)) {
			if (zobSplit.data.length > 1) {
				const entries: string[] = [];
				zobSplit.data.forEach((position) => {
					position.splits.forEach((sector) => {
						entries.push(
							`split:c:${sector.replaceAll('ZOB', '')}`,
							position.callsign.replaceAll('CLE_', '').replaceAll('_CTR', ''),
						);
					});
				});
				await msetWithTtl(redis, entries);
			} else {
				await deleteByPattern(redis, 'split:c:*');
			}
		}
	} catch (e) {
		console.error('error fetching zob split', e instanceof Error ? e.message : e);
	}

	try {
		const { data: vnasConfiguration } = await axios.get<VnasConfiguration>(
			'https://configuration.vnas.vatsim.net/',
		);

		const primaryEnvironment = vnasConfiguration.environments.find(
			(e) => e.isPrimary && !e.isDisabled,
		);
		if (!primaryEnvironment) {
			throw new Error('vNAS configuration has no primary environment');
		}

		const { data: activeConfiguration } = await axios.get<VnasActiveConfiguration>(
			`${primaryEnvironment.apiBaseUrl}/artccs/ZID/airspace-configuration`,
		);

		if (!activeConfiguration.id) {
			await deleteByPattern(redis, 'split:i:*');
		} else {
			const findConfiguration = (artcc: VnasArtcc) =>
				artcc.airspaceConfigurations?.find((c) => c.id === activeConfiguration.id);

			let airspaceConfiguration = findConfiguration(
				await getZidArtcc(vnasConfiguration.dataApiBaseUrl),
			);

			if (!airspaceConfiguration) {
				airspaceConfiguration = findConfiguration(
					await getZidArtcc(vnasConfiguration.dataApiBaseUrl, true),
				);
			}

			if (!airspaceConfiguration) {
				console.error(`active configuration ${activeConfiguration.id} not found for ZID`);
				await deleteByPattern(redis, 'split:i:*');
			} else {
				const assignments: ZidSectorAssignment[] = (
					airspaceConfiguration.sectorAssignments ?? []
				).map((a) => ({
					owningSectorId: a.owningSectorId.trim(),
					assignedIds: (a.assignedIds ?? []).map((id) => id.trim()),
				}));

				for (const override of activeConfiguration.overrides ?? []) {
					const owner = override.owningSectorId.trim();
					const sectorIds = (override.sectorIds ?? []).map((id) => id.trim());
					if (sectorIds.length === 0) continue;

					const overridden = new Set(sectorIds);
					for (const assignment of assignments) {
						assignment.assignedIds = assignment.assignedIds.filter((id) => !overridden.has(id));
					}

					let target = assignments.find((a) => a.owningSectorId === owner);
					if (!target) {
						target = { owningSectorId: owner, assignedIds: [] };
						assignments.push(target);
					}
					target.assignedIds.push(...sectorIds);
				}

				const entries: string[] = [];
				for (const assignment of assignments) {
					const owner = assignment.owningSectorId.replace(/\D/g, '');
					if (owner === '') continue;

					for (const id of assignment.assignedIds) {
						if (!/^\d+$/.test(id)) continue;
						entries.push(`split:i:${id}`, owner);
					}
				}

				if (entries.length === 0) {
					await deleteByPattern(redis, 'split:i:*');
				} else {
					await msetWithTtl(redis, entries);
				}
			}
		}
	} catch (e) {
		console.error('error fetching zid split', e instanceof Error ? e.message : e);
	}

	try {
		const { data: zkcSplit } = await axios.get<ZKCSplit>('https://vzkc.org/api/splits/active');

		const entries: string[] = [];
		zkcSplit.sectors.forEach((s) => {
			const owner = s.owner.replace(/\D/g, '');

			entries.push(`split:k:${s.sectorId}`, owner);
		});

		await msetWithTtl(redis, entries);
	} catch (e) {
		console.error('error fetching zkc split', e instanceof Error ? e.message : e);
	}
}
