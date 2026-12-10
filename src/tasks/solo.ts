import { DateTime } from 'luxon';
import discord from '../helpers/discord.js';
import { clearCachePrefix } from '../helpers/redis.js';
import { vatusaApi } from '../helpers/vatusa.js';
import zau, { ZAU_FACILITIES } from '../helpers/zau.js';
import { ACTION_TYPE, DossierModel } from '../models/dossier.js';
import { SoloEndorsementModel } from '../models/soloEndorsement.js';

export async function soloExpiringNotifications() {
	if (!process.env['DISCORD_TOKEN'] || process.env['DISCORD_TOKEN'] === '') {
		console.log('Skipping Solo Endorsement Expiration Check due to no Discord token.');
		return;
	}

	if (!zau.isProd) {
		console.log('Skipping Solo Endorsement Expiration Check due to non-production environment.');
		return;
	}

	const today = DateTime.utc().startOf('day');
	const twoDaysFromNow = today.plus({ days: 2 });

	const solos = await SoloEndorsementModel.find({
		deleted: false,
		expires: {
			$gt: today.toJSDate(),
			$lte: twoDaysFromNow.toJSDate(),
		},
		notified: { $ne: true },
	})
		.populate('student', 'fname lname')
		.exec();

	for (const solo of solos) {
		try {
			if (!solo.student) {
				console.log('Skipping solo endorsement notification: student not found', solo.studentCid);

				solo.notified = true;
				await solo.save();

				continue;
			}

			solo.notified = true;
			await solo.save();

			await discord.sendMessage('1107470185218199562', {
				content: `:timer: **SOLO ENDORSEMENT EXPIRING SOON** :timer:\n<@&1215950778120933467>\n\nStudent Name: ${solo.student.name}\nExpiration Date: ${DateTime.fromJSDate(solo.expires).toUTC().toFormat(zau.DATE_FORMAT)} (<t:${Math.floor(solo.expires.getTime() / 1000)}:R>)\nPosition: ${solo.position}\n\n[Manage Solo Endorsements](https://${process.env['DOMAIN']}/ins/solo)`,
			});
		} catch (err) {
			console.log('Error posting solo endorsement expiration to discord', err);
		}
	}
}

export async function syncVatusaSoloEndorsements() {
	try {
		const { data } = await vatusaApi.get('/solo');

		if (!data || !data.data) return;

		for (const solo of data.data) {
			if (solo.position.length < 3) continue;

			const facility = solo.position.slice(0, 3);
			if (!ZAU_FACILITIES.includes(facility)) continue;

			const match = await SoloEndorsementModel.findOne({ vatusaId: solo.id }).exec();
			if (match) {
				const nextExpires = DateTime.fromJSDate(new Date(solo.expires)).toUTC().startOf('day');
				const currentExpires = DateTime.fromJSDate(match.expires).toUTC().startOf('day');

				if (!currentExpires.equals(nextExpires)) {
					if (nextExpires > currentExpires) {
						match.notified = false;
					}

					match.expires = nextExpires.toJSDate();
					await match.save();
					await clearCachePrefix('solo');
				}

				continue;
			}

			const expires = DateTime.fromJSDate(new Date(solo.expires)).toUTC().startOf('day');

			const exists = await SoloEndorsementModel.findOne({
				studentCid: solo.cid,
				position: solo.position,
				vatusaId: 0,
				deleted: false,
				expires: { $gte: expires.toJSDate(), $lt: expires.plus({ days: 1 }).toJSDate() },
			}).exec();
			if (exists) {
				exists.vatusaId = solo.id;
				exists.expires = new Date(solo.expires);
				await exists.save();
				await clearCachePrefix('solo');

				continue;
			}

			console.log(
				'VATUSA has an extra solo endorsement, creating',
				solo.cid,
				solo.position,
				solo.expires,
			);

			await SoloEndorsementModel.create({
				studentCid: solo.cid,
				instructorCid: -1,
				expires: new Date(solo.expires),
				position: solo.position,
				vatusaId: solo.id,
				createdAt: solo.created_at,
			});

			await clearCachePrefix('solo');

			await DossierModel.create({
				by: -1,
				affected: solo.cid,
				action: `An external service issued a solo endorsement for %a to work ${solo.position} until ${DateTime.fromJSDate(new Date(solo.expires)).toUTC().toFormat(zau.DATE_FORMAT)}`,
				actionType: ACTION_TYPE.CREATE_SOLO_ENDORSEMENT,
			});
		}
	} catch (err) {
		console.error(`Error syncing VATUSA solo endorsements:`, err);
	}
}
