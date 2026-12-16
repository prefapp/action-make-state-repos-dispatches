const logger = require('../utils/logger')
const refHelper = require('../utils/ref-helper')
const textHelper = require('../utils/text-helper')
const path = require('path')
const fs = require('fs')
const { minimatch } = require('minimatch')
const configHelper = require('../utils/config-helper')

const TFWORKSPACE_PLATFORM_TYPE = 'tfworkspaces'
const CONCRETE_IMAGE_TYPES = ['snapshots', 'releases']

/**
 * A `type: any` dispatch carries no repository or registry of its own, so its
 * expected image location is derived from the concrete image type of the
 * summary entry being matched. Deriving it per entry keeps a single deployment
 * resolving to a single dispatch while still refusing entries that point at a
 * repository or registry the deployment never asked for.
 *
 * If both `image_repo` and `registry` are explicitly provided on the dispatch,
 * they form a complete location and no registry config is required.
 */
function resolveExpectedImageLocation(entry, dispatch, context) {
  if (!CONCRETE_IMAGE_TYPES.includes(entry.image_type)) {
    throw new Error(
      `Build summary entry for flavor ${entry.flavor} and version ` +
        `${entry.version} has image_type '${entry.image_type}', expected one ` +
        `of ${CONCRETE_IMAGE_TYPES.join(', ')}`
    )
  }

  // Fully overridden location needs no config
  if (dispatch.image_repo && dispatch.registry) {
    return {
      repository: dispatch.image_repo,
      registry: dispatch.registry
    }
  }

  const registryConfig = context.registriesConfig[entry.image_type]

  if (
    !registryConfig ||
    !registryConfig.base_paths ||
    !registryConfig.base_paths.services
  ) {
    throw new Error(
      `No ${entry.image_type} registry configuration found to resolve the ` +
        `image location of a type "any" dispatch`
    )
  }

  return {
    repository:
      dispatch.image_repo ||
      `${registryConfig.base_paths.services}/${context.defaultImageRepository}`,
    registry: dispatch.registry || registryConfig.registry
  }
}

function matchesImageLocation(entry, dispatch, context) {
  if (dispatch.type !== 'any') {
    return (
      entry.image_type === dispatch.type &&
      entry.repository === dispatch.image_repo &&
      entry.registry ===
        (dispatch.registry || context.defaultRegistries[dispatch.type])
    )
  }

  const expected = resolveExpectedImageLocation(entry, dispatch, context)

  return (
    entry.repository === expected.repository &&
    entry.registry === expected.registry
  )
}

function getListFromInput(input) {
  return input.replace(' ', '').split(',')
}

async function makeDispatches(gitController) {
  const summaryTable = [
    [
      { data: 'State repository', header: true },
      { data: 'Tenant', header: true },
      { data: 'Application', header: true },
      { data: 'Env', header: true },
      { data: 'Service Name', header: true },
      { data: 'Image', header: true },
      { data: 'Reviewers', header: true },
      { data: 'Base Folder', header: true },
      { data: 'Status', header: true }
    ]
  ]
  const payloadCtx = gitController.getPayloadContext()

  // Parse action inputs
  logger.debug('Parsing action inputs')

  const {
    dispatchesFilePath,
    appsFolderPath,
    platformsFolderPath,
    registriesFolderPath,
    imageType,
    defaultReleasesRegistry,
    defaultSnapshotsRegistry,
    buildSummary,
    flavorFilter,
    envFilter,
    tenantFilter,
    clusterFilter,
    overwriteVersion,
    overwriteEnv,
    overwriteTenant,
    reviewers,
    checkRunName
  } = gitController.getAllInputs()

  try {
    logger.debug(
      'Loading dispatches file content from path',
      dispatchesFilePath
    )
    const dispatchesFileContent = await getDispatchesFileContent(
      dispatchesFilePath,
      gitController,
      payloadCtx
    )

    const dispatchesData = configHelper.configParse(
      dispatchesFileContent,
      'base64'
    )
    logger.debug('Dispatches file content (validated)', dispatchesData)

    let getBuildSummaryData = async (version, type) =>
      await getLatestBuildSummary(version, type, gitController, checkRunName)

    if (buildSummary) {
      const parsedBuildSummary = JSON.parse(buildSummary)

      configHelper.validateBuildSummary(parsedBuildSummary)

      getBuildSummaryData = async _ => parsedBuildSummary
    }

    const defaultRegistries = {
      releases: defaultReleasesRegistry,
      snapshots: defaultSnapshotsRegistry
    }

    const reviewersList = getListFromInput(reviewers)
    const imageTypesList =
      imageType === '*' ? ['releases', 'snapshots', 'any'] : [imageType, 'any']
    const flavorsList =
      flavorFilter === '*' ? '*' : getListFromInput(flavorFilter)
    const envFilterList = envFilter === '*' ? '*' : getListFromInput(envFilter)
    const tenantFilterList =
      tenantFilter === '*' ? '*' : getListFromInput(tenantFilter)
    const clusterFilterList =
      clusterFilter === '*' ? '*' : getListFromInput(clusterFilter)

    const repoContext = gitController.getRepoContext()
    const defaultImageRepository = `${repoContext.owner}/${repoContext.repo}`
    const appConfig = configHelper.getAppsConfig(appsFolderPath)
    const clusterConfig = configHelper.getPlatformsConfig(platformsFolderPath)
    const registriesConfig = configHelper.getRegistriesConfig(
      registriesFolderPath,
      defaultSnapshotsRegistry,
      defaultReleasesRegistry
    )

    const imageLocationContext = {
      registriesConfig,
      defaultImageRepository,
      defaultRegistries
    }

    const dispatchList = createDispatchList(
      defaultImageRepository,
      dispatchesData.deployments,
      reviewersList,
      payloadCtx.repo,
      appConfig,
      clusterConfig,
      registriesConfig,
      overwriteVersion,
      overwriteTenant,
      overwriteEnv
    )

    if (dispatchList.length !== 0) {
      const groupedDispatches = {}
      for (const data of dispatchList) {
        if (
          isDispatchValid(
            data,
            imageTypesList,
            flavorsList,
            envFilterList,
            tenantFilterList,
            clusterFilterList
          )
        ) {
          const resolvedVersion = await refHelper.getLatestRef(
            data.version,
            gitController
          )

          // Snapshots are built keyed by a dereferenced identifier: the
          // dereferenced commit (short SHA) for tags, or the branch name for
          // branches. Check those first, then fall back to the resolved ref.
          // `any` dispatches get the same treatment when dispatching snapshots.
          const isBranch = data.version.startsWith('$branch_')
          const resolvedVersions = [resolvedVersion]
          let dereferencedRef = null
          const isSnapshotDispatch =
            data.type === 'snapshots' || imageType === 'snapshots'
          if (isSnapshotDispatch && resolvedVersion) {
            if (isBranch) {
              resolvedVersions.push(data.version.replace(/^\$branch_/, ''))
            } else {
              dereferencedRef =
                await gitController.getDereferencedRef(resolvedVersion)
              if (dereferencedRef)
                resolvedVersions.unshift(dereferencedRef.substring(0, 7))
            }
          }

          const commitRef = dereferencedRef || resolvedVersion
          const commitUrl = commitRef
            ? `https://github.com/${payloadCtx.owner}/${payloadCtx.repo}/commit/${commitRef}`
            : ''

          const stateRepoName =
            data.state_repo || appConfig[data.app].state_repo
          const buildSummaryObj = await getBuildSummaryData(
            data.version,
            data.type
          )

          if (!buildSummaryObj)
            throw new Error(
              `No build summary found for version ${data.version}, image_type: ${data.type}.${commitUrl ? ` Commit: ${commitUrl}` : ''}`
            )

          logger.debug(
            '📜 Summary builds >',
            JSON.stringify(buildSummaryObj, null, 2)
          )

          logger.debug(
            '🔍 Filtering by:',
            `flavor: ${data.flavor}, ` +
              `version: ${resolvedVersions.join(', ')}, ` +
              `image_type: ${data.type},` +
              `image_repo: ${data.image_repo || 'N/A'}, ` +
              `registry: ${data.registry || (data.type === 'any' ? 'N/A' : defaultRegistries[data.type])}`
          )

          let imageData = null
          for (const candidateVersion of resolvedVersions) {
            imageData = buildSummaryObj.filter(
              entry =>
                entry.flavor === data.flavor &&
                entry.version === candidateVersion &&
                matchesImageLocation(entry, data, imageLocationContext)
            )[0]

            if (imageData) break
          }

          if (!imageData)
            throw new Error(
              `Build summary not found for flavor: ${data.flavor}, version: ${resolvedVersion || data.version}, image_type: ${data.type}, image_repo: ${data.image_repo || 'N/A'}, registry: ${data.registry || (data.type === 'any' ? 'N/A' : defaultRegistries[data.type])}.${commitUrl ? ` Commit: ${commitUrl}` : ''}`
            )

          logger.debug('🖼 Image data >', JSON.stringify(imageData, null, 2))

          data.image =
            `${imageData.registry}/` +
            `${imageData.repository}:${imageData.image_tag}`

          const dispatchStatus = '✔ Dispatching'

          updateSummaryTable(
            data,
            dispatchStatus,
            `${stateRepoName}`,
            summaryTable
          )

          gitController.handleNotice(
            `Dispatching image ${data.image} to state repo ${stateRepoName} ` +
              `for services ` +
              `${(data.service_name_list || data.image_keys).join(', ')} ` +
              `with dispatch event type ${data.dispatch_event_type}`
          )

          data.message = dispatchStatus
          groupedDispatches[stateRepoName] =
            groupedDispatches[stateRepoName] ?? {} // Initialize as an empty object if the property doesn't exist
          groupedDispatches[stateRepoName][data.dispatch_event_type] =
            groupedDispatches[stateRepoName][data.dispatch_event_type] ?? [] // Initialize as an empty array if the property doesn't exist
          groupedDispatches[stateRepoName][data.dispatch_event_type].push(data)
        }
      }

      if (Object.keys(groupedDispatches).length === 0) {
        logger.warn(
          `No dispatch found matching the filters: ` +
            `Type=${imageTypesList}, ` +
            `Flavor=${flavorsList}, ` +
            `Env=${envFilterList}, ` +
            `Tenant=${tenantFilterList}, ` +
            `Platform=${clusterFilterList}. `
        )
      } else {
        const resultList = []
        for (const stateRepo in groupedDispatches) {
          for (const dispatchEventType in groupedDispatches[stateRepo]) {
            const result = await gitController.dispatch(
              stateRepo, // They all belong to the same repo
              dispatchEventType, // They all have the same dispatch_event_type
              groupedDispatches[stateRepo][dispatchEventType]
            )
            resultList.push(result)
          }
        }

        return resultList
      }
    }

    return []
  } catch (error) {
    console.log(error)

    // Fail the workflow run if an error occurs
    gitController.handleFailure(error.message)
  } finally {
    logger.info(
      `Config file used: https://github.com/${payloadCtx.owner}/` +
        `${payloadCtx.repo}/blob/${payloadCtx.sha}/${dispatchesFilePath}`
    )
    gitController.handleSummary('Dispatches summary', summaryTable)
  }
}

async function getDispatchesFileContent(filePath, gitController, payloadCtx) {
  try {
    return await gitController.getFileContent(filePath, payloadCtx.sha)
  } catch (err) {
    throw new Error(
      `Error getting make_dispatches.yaml file from ref ${payloadCtx.ref}: ${err.message}`
    )
  }
}

function createDispatchList(
  defaultImageRepository,
  deployments,
  reviewersList,
  repo,
  appConfig,
  clusterConfig,
  registriesConfig,
  versionOverride = '',
  tenantOverride = '',
  envOverride = ''
) {
  try {
    const dispatchList = []

    for (const deployment of deployments) {
      const chosenCluster = deployment.platform

      if (!clusterConfig[chosenCluster]) {
        throw new Error(
          `Error when creating dispatch list: ${chosenCluster} ` +
            `platform configuration does not exist`
        )
      }

      if (!clusterConfig[chosenCluster].tenants.includes(deployment.tenant)) {
        throw new Error(
          `Error when creating dispatch list: ${chosenCluster} ` +
            `platform configuration does not include tenant ${deployment.tenant}`
        )
      }

      if (!clusterConfig[chosenCluster].envs.includes(deployment.env)) {
        throw new Error(
          `Error when creating dispatch list: ${chosenCluster} ` +
            `platform configuration does not include env ${deployment.env}`
        )
      }

      if (
        clusterConfig[chosenCluster].type === TFWORKSPACE_PLATFORM_TYPE &&
        !deployment.claim
      ) {
        throw new Error(
          `Error when creating dispatch list: ${TFWORKSPACE_PLATFORM_TYPE} ` +
            `type clusters must set the 'claim' config value`
        )
      }

      if (!appConfig[deployment.application]) {
        throw new Error(
          `Error when creating dispatch list: ${deployment.application} ` +
            `application configuration does not exist`
        )
      }

      if (deployment.service_names && deployment.image_keys) {
        throw new Error(
          `Error when creating dispatch list: ${deployment.application} ` +
            `for tenant ${deployment.tenant}, flavor ${deployment.flavor} ` +
            `type ${deployment.type} and env ${deployment.env} ` +
            `has values for both service_names and image_keys. ` +
            `Unset one of them before continuing.`
        )
      }

      let showWarning = true
      for (const serviceData of appConfig[deployment.application].services) {
        if (defaultImageRepository === serviceData.repo.toLowerCase()) {
          let makeDispatch = false
          if (deployment.service_names) {
            for (const serviceName of deployment.service_names) {
              if (serviceData.service_names.includes(serviceName)) {
                makeDispatch = true
                break
              }
            }
          } else {
            makeDispatch = true
          }

          if (makeDispatch) {
            showWarning = false

            const imageRepo =
              deployment.image_repository ||
              (deployment.type === 'any'
                ? ''
                : `${registriesConfig[deployment.type].base_paths['services']}/${defaultImageRepository}`)

            const basePath =
              deployment.base_path ||
              path.join(clusterConfig[chosenCluster].type, chosenCluster)

            dispatchList.push({
              type: deployment.type,
              flavor: deployment.flavor,
              version: versionOverride || deployment.version,
              tenant: tenantOverride || deployment.tenant,
              app: deployment.application,
              env: envOverride || deployment.env,
              state_repo: deployment.state_repo,
              service_name_list: deployment.service_names,
              image_keys: deployment.image_keys,
              claim: deployment.claim,
              registry:
                deployment.registry ||
                (deployment.type === 'any'
                  ? ''
                  : registriesConfig[deployment.type].registry),
              image_repo: imageRepo,
              dispatch_event_type:
                deployment.dispatch_event_type ||
                `dispatch-image-${clusterConfig[chosenCluster].type}`,
              reviewers: reviewersList,
              repository_caller: repo,
              technology: clusterConfig[chosenCluster].type,
              platform: chosenCluster,
              base_folder: basePath
            })
          }
        }
      }

      if (showWarning) {
        logger.warn(
          `No matching configuration found for deployment with ` +
            `application ${deployment.application}, ` +
            `tenant ${deployment.tenant}, flavor ${deployment.flavor}, ` +
            `type ${deployment.type}, env ${deployment.env} ` +
            `${deployment.service_names ? ` and services ${deployment.service_names}` : ''}`
        )
      }
    }

    return dispatchList
  } catch (e) {
    throw new Error(`Error happened when trying to create dispatch list: ${e}`)
  }
}

async function getLatestBuildSummary(
  version,
  type,
  gitController,
  checkRunName
) {
  try {
    const ref = await refHelper.getLatestRef(version, gitController, false)

    if (!ref) return null

    let summaryData
    let dereferencedRef

    if (type === 'snapshots') {
      const dereferenceTarget = version.startsWith('$branch_') ? version : ref
      dereferencedRef =
        await gitController.getDereferencedRef(dereferenceTarget)

      if (dereferencedRef) {
        summaryData = await gitController.getSummaryDataForRef(
          dereferencedRef,
          checkRunName
        )
      }

      if (!summaryData || !summaryData.summary) {
        summaryData = await gitController.getSummaryDataForRef(
          ref,
          checkRunName
        )
      }
    } else {
      summaryData = await gitController.getSummaryDataForRef(ref, checkRunName)
    }

    if (!summaryData || !summaryData.summary) {
      const payloadCtx = gitController.getPayloadContext()
      const commitRef = dereferencedRef || ref

      throw new Error(
        `No build summary found for version ${version} ` +
          `(commit: https://github.com/${payloadCtx.owner}/${payloadCtx.repo}/commit/${commitRef})`
      )
    }

    const buildSummary = textHelper.parseFile(
      summaryData.summary.replace('```yaml', '').replace('```', '')
    )

    configHelper.validateBuildSummary(buildSummary)

    return buildSummary
  } catch (err) {
    throw new Error(
      `Error while getting the latest build summary: ${err.message}`
    )
  }
}

function isDispatchValid(
  dispatch,
  imageTypesList,
  flavorsList,
  envFilterList,
  tenantFilterList,
  clusterFilterList
) {
  return (
    imageTypesList.includes(dispatch.type) &&
    (flavorsList === '*' ||
      flavorsList.filter(f => minimatch(dispatch.flavor, f)).length === 1) &&
    (envFilterList === '*' || envFilterList.includes(dispatch.env)) &&
    (tenantFilterList === '*' || tenantFilterList.includes(dispatch.tenant)) &&
    (clusterFilterList === '*' || clusterFilterList.includes(dispatch.platform))
  )
}

function updateSummaryTable(
  dispatch,
  dispatchStatus,
  stateRepoName,
  summaryTable
) {
  summaryTable.push([
    `<a href="https://www.github.com/${stateRepoName}/pulls">${stateRepoName}</a>`,
    dispatch.tenant,
    dispatch.app,
    dispatch.env,
    (dispatch.service_name_list || dispatch.image_keys).join(', '),
    dispatch.image,
    dispatch.reviewers.join(', '),
    dispatch.base_folder || '',
    dispatchStatus
  ])
}

module.exports = {
  makeDispatches,
  createDispatchList,
  getLatestBuildSummary,
  getDispatchesFileContent,
  isDispatchValid,
  updateSummaryTable,
  matchesImageLocation,
  resolveExpectedImageLocation
}
