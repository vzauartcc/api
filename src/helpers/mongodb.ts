import { UserModel, type IUser } from '../models/user.js';
import zau from './zau.js';

export function userSelector(isStaff: boolean): string {
	let select = '-idsToken -discordInfo -discord -broadcast';
	if (!isStaff) {
		select += ' -email -history -joinDate -removalDate -trainingMilestones';
	}

	return select;
}

export async function getUsersWithPrivacy(user: IUser, findOptions = {}) {
	const isStaff = user.isStaff || user.isTrainingStaff || user.rating >= 11;
	const memberNameProjection = {
		$cond: {
			if: { $eq: ['$prefName', true] },
			then: { $toString: '$cid' },
			else: '$lname',
		},
	};
	const projectLName = isStaff ? '$lname' : memberNameProjection;

	const scope = isStaff ? 'staff' : 'member';
	const base = Object.keys(findOptions).length === 0 ? 'users' : 'user';
	const cacheKey = `${base}-${scope}-${JSON.stringify(findOptions)}`;

	const results = await UserModel.aggregate([
		{ $match: { ...findOptions, deleted: { $ne: true } } },
		{
			$unset: userSelector(isStaff).replaceAll('-', '').split(' '),
		},
		{
			$addFields: {
				lname: projectLName,
				name: { $concat: ['$fname', ' ', projectLName] },
				ratingsArrayS: [...zau.ratingsShort],
				ratingsArrayL: [...zau.ratingsLong],
			},
		},
		{
			$addFields: {
				ratingShort: {
					$arrayElemAt: ['$ratingsArrayS', '$rating'],
				},
				ratingLong: {
					$arrayElemAt: ['$ratingsArrayL', '$rating'],
				},
			},
		},
		{
			$lookup: {
				from: 'absence',
				localField: 'cid',
				foreignField: 'controller',
				as: 'absence',
				pipeline: [
					{ $match: { expirationDate: { $gt: new Date() }, deleted: { $ne: true } } },
					{ $project: { controller: 1, expirationDate: 1 } },
				],
			},
		},
		{
			$lookup: {
				from: 'certifications',
				localField: 'certCodes',
				foreignField: 'code',
				as: 'certifications',
			},
		},
		{
			$lookup: {
				from: 'roles',
				localField: 'roleCodes',
				foreignField: 'code',
				as: 'roles',
			},
		},
		{
			$project: {
				prefName: 0,
				deleted: 0,
				deletedAt: 0,
				createdAt: 0,
				updatedAt: 0,
				ratingsArrayS: 0,
				ratingsArrayL: 0,
			},
		},
		{
			$sort: {
				lname: 1,
				fname: 1,
				oi: 1,
			},
		},
	])
		.cache('1 minute', cacheKey)
		.exec();

	return results;
}
